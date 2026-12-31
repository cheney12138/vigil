import AppKit
import SwiftUI

// ============================================================================
// SettingsView — Vigil 左右分栏设置主视图与 4 大分类面板
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)` 与 `.compositingGroup()`；
// 2. 标题上方无英文 eyebrow/kicker 标签，无渐变文字，无 emoji 图标，无嵌套卡片；
// 3. 所有交互与切页动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum HarnessWorkshopSubtab: String, CaseIterable, Identifiable, Sendable {
    case costAndHygiene
    case hygieneAudit
    case rulesAndCleanup
    case localCleanup

    var id: String { rawValue }

    var title: String {
        switch self {
        case .costAndHygiene: return "消耗分析"
        case .hygieneAudit: return "换窗记录"
        case .rulesAndCleanup: return "规则管理"
        case .localCleanup: return "本机清理"
        }
    }

    var icon: String {
        switch self {
        case .costAndHygiene: return "flame"
        case .hygieneAudit: return "clock.arrow.circlepath"
        case .rulesAndCleanup: return "checkmark.seal"
        case .localCleanup: return "tray.and.arrow.down"
        }
    }
}

enum RulesCleanupTopFilter: String, CaseIterable, Identifiable, Sendable {
    case pendingReview
    case activeRules
    case unused
    case convertible
    case archived
    case audit

    var id: String { rawValue }

    var title: String {
        switch self {
        case .pendingReview: return "待审建议"
        case .activeRules: return "生效中规则"
        case .unused: return "闲置未用"
        case .convertible: return "可转拦截"
        case .archived: return "已归档"
        case .audit: return "触发记录"
        }
    }

    var targetWorkshopSubtab: HarnessWorkshopSubtab {
        switch self {
        case .pendingReview, .activeRules, .audit:
            return .rulesAndCleanup
        case .unused, .convertible, .archived:
            return .localCleanup
        }
    }
}

enum IslandScreenSubtab: String, CaseIterable, Identifiable, Sendable {
    case notchAndSound
    case remoteNotify

    var id: String { rawValue }

    var title: String {
        switch self {
        case .notchAndSound: return "灵动岛与提示音"
        case .remoteNotify: return "离桌远程通知"
        }
    }
}

enum DataSourcesSubtab: String, CaseIterable, Identifiable, Sendable {
    case agents
    case models

    var id: String { rawValue }

    var title: String {
        switch self {
        case .agents: return "工具与运行"
        case .models: return "外部 AI 模型"
        }
    }
}

struct SettingsRoute: Equatable, Sendable {
    var tab: SettingsTab
    var islandScreenSubtab: IslandScreenSubtab = .notchAndSound
    var dataSourcesSubtab: DataSourcesSubtab
    var workshopSubtab: HarnessWorkshopSubtab
    var rulesSubtab: ApprovalRulesSubtab

    var displayLabel: String {
        switch tab {
        case .islandScreen:
            return "\(tab.title) · \(islandScreenSubtab.title)"
        case .rulesAndAudit:
            return "\(tab.title) · \(rulesSubtab.title)"
        case .toolsAndRuntime:
            return "\(tab.title) · \(dataSourcesSubtab.title)"
        case .savingsAndCleanup:
            return "\(tab.title) · \(workshopSubtab.title)"
        default:
            return tab.title
        }
    }
}

@MainActor
@Observable
final class SettingsNavigationModel {
    nonisolated static let aiUsageAuditAnchorId = "vigil-ai-usage-audit"
    nonisolated static let contextPolicyAnchorId = "vigil-context-policy-section"
    nonisolated static let autoGuardDangerousCommandAnchorId = "auto-guard-dangerous-command"
    nonisolated static let autoGuardGitPushReleaseAnchorId = "auto-guard-git-push-release"
    nonisolated static let autoGuardHeadlessGitAnchorId = "auto-guard-headless-git"
    nonisolated static let autoGuardSecretAnchorId = "auto-guard-secret"
    nonisolated static let autoGuardImmuneAnchorId = "vigil-immune-graduation-section"

    private static weak var activeInstance: SettingsNavigationModel?
    private static var pendingWorkshopSubtab: HarnessWorkshopSubtab?
    private static var pendingRulesSubtab: ApprovalRulesSubtab?
    private static var pendingRulesCleanupFilter: RulesCleanupTopFilter?
    private static var pendingDataSourcesSubtab: DataSourcesSubtab?
    private static var pendingScrollTargetId: String?
    private static var pendingPolicyRuleDraftRequest: PolicyRulePrefillDraft?
    private static var pendingCodeRuleDraftRequest: CodeRulePrefillDraft?
    private static var pendingInspectPolicyRuleIdRequest: String?
    private static var pendingAiUsageAuditHighlight: Bool = false
    private static var pendingContextPolicyHighlight: Bool = false
    private static var pendingExpandRetrospectiveSection: Bool = false

    static func registerActive(_ instance: SettingsNavigationModel) {
        activeInstance = instance
    }

    static func unregisterActive(_ instance: SettingsNavigationModel) {
        if activeInstance === instance {
            activeInstance = nil
        }
    }

    /// 当设置窗口已挂载时，立即消费待处理的规则页跳转/滚动/检查请求（避免已停留在规则 tab 时 onChange 不触发）。
    static func flushPendingRulesNavigationIfActive() {
        guard let active = activeInstance else { return }
        if let subtab = consumePendingRulesSubtab() {
            active.selectedTab = .rulesAndAudit
            active.selectRulesSubtab(subtab)
        }
        if let ruleDraft = consumePendingPolicyRuleDraftRequest() {
            active.openPolicyRuleDraft(ruleDraft)
        } else if let codeDraft = consumePendingCodeRuleDraftRequest() {
            active.openCodeRuleDraft(codeDraft)
        } else if let ruleId = consumePendingInspectPolicyRuleIdRequest() {
            active.openPersistedPolicyRule(ruleId)
        } else if let targetId = consumePendingScrollTarget() {
            active.requestScroll(to: targetId)
        }
    }

    static func requestPendingWorkshopSubtab(_ subtab: HarnessWorkshopSubtab?) {
        pendingWorkshopSubtab = subtab
    }

    static func consumePendingWorkshopSubtab() -> HarnessWorkshopSubtab? {
        defer { pendingWorkshopSubtab = nil }
        return pendingWorkshopSubtab
    }

    static func requestPendingRulesSubtab(_ subtab: ApprovalRulesSubtab?) {
        pendingRulesSubtab = subtab
    }

    static func consumePendingRulesSubtab() -> ApprovalRulesSubtab? {
        defer { pendingRulesSubtab = nil }
        return pendingRulesSubtab
    }

    static func requestPendingRulesCleanupFilter(_ filter: RulesCleanupTopFilter?) {
        pendingRulesCleanupFilter = filter
    }

    static func consumePendingRulesCleanupFilter() -> RulesCleanupTopFilter? {
        defer { pendingRulesCleanupFilter = nil }
        return pendingRulesCleanupFilter
    }

    static func requestPendingDataSourcesSubtab(_ subtab: DataSourcesSubtab?) {
        pendingDataSourcesSubtab = subtab
    }

    static func consumePendingDataSourcesSubtab() -> DataSourcesSubtab? {
        defer { pendingDataSourcesSubtab = nil }
        return pendingDataSourcesSubtab
    }

    static func requestPendingScrollTarget(_ targetId: String?) {
        pendingScrollTargetId = targetId
    }

    static func consumePendingScrollTarget() -> String? {
        defer { pendingScrollTargetId = nil }
        return pendingScrollTargetId
    }

    static func requestPendingPolicyRuleDraft(_ draft: PolicyRulePrefillDraft?) {
        pendingPolicyRuleDraftRequest = draft
    }

    static func consumePendingPolicyRuleDraftRequest() -> PolicyRulePrefillDraft? {
        defer { pendingPolicyRuleDraftRequest = nil }
        return pendingPolicyRuleDraftRequest
    }

    static func requestPendingCodeRuleDraft(_ draft: CodeRulePrefillDraft?) {
        pendingCodeRuleDraftRequest = draft
    }

    static func consumePendingCodeRuleDraftRequest() -> CodeRulePrefillDraft? {
        defer { pendingCodeRuleDraftRequest = nil }
        return pendingCodeRuleDraftRequest
    }

    static func requestPendingInspectPolicyRuleId(_ ruleId: String?) {
        pendingInspectPolicyRuleIdRequest = ruleId
    }

    static func consumePendingInspectPolicyRuleId() -> String? {
        consumePendingInspectPolicyRuleIdRequest()
    }

    private static func consumePendingInspectPolicyRuleIdRequest() -> String? {
        defer { pendingInspectPolicyRuleIdRequest = nil }
        return pendingInspectPolicyRuleIdRequest
    }

    static func requestPendingAiUsageAuditHighlight() {
        pendingAiUsageAuditHighlight = true
    }

    static func consumePendingAiUsageAuditHighlight() -> Bool {
        defer { pendingAiUsageAuditHighlight = false }
        return pendingAiUsageAuditHighlight
    }

    static func requestPendingContextPolicyHighlight() {
        pendingContextPolicyHighlight = true
    }

    static func consumePendingContextPolicyHighlight() -> Bool {
        defer { pendingContextPolicyHighlight = false }
        return pendingContextPolicyHighlight
    }

    static func requestPendingExpandRetrospective() {
        pendingExpandRetrospectiveSection = true
    }

    static func consumePendingExpandRetrospective() -> Bool {
        defer { pendingExpandRetrospectiveSection = false }
        return pendingExpandRetrospectiveSection
    }

    var selectedTab: SettingsTab {
        didSet {
            if oldValue != selectedTab {
                dismissPromotedRuleBanner()
            }
        }
    }
    var islandScreenSubtab: IslandScreenSubtab
    var dataSourcesSubtab: DataSourcesSubtab
    var workshopSubtab: HarnessWorkshopSubtab
    var rulesSubtab: ApprovalRulesSubtab
    var focusedPlaybookId: String?
    var focusedPlaybookNonce: Int = 0
    var focusedSourceId: String?
    var focusedSourceNonce: Int = 0
    var scrollTargetId: String?
    var scrollTargetNonce: Int = 0
    var highlightedAiUsageAuditNonce: Int = 0
    var highlightedContextPolicyNonce: Int = 0
    var pendingPolicyRuleDraft: PolicyRulePrefillDraft?
    var pendingInspectPolicyArtifact: ManagedArtifactItem?
    var pendingInspectPolicyRuleId: String? = nil
    var pendingCodeRuleDraft: CodeRulePrefillDraft? = nil
    var pendingInspectCodeRuleId: String? = nil
    var pendingDeliveryContractDraft: DeliveryContractPrefillDraft? = nil
    var pendingInspectDeliveryContractId: String? = nil
    var policyRuleHandoffNonce: Int = 0
    private(set) var pendingRulesCleanupFilter: RulesCleanupTopFilter? = nil
    var rulesCleanupFilterNonce: Int = 0
    private var pendingExpandRetrospective: Bool = false
    var expandRetrospectiveNonce: Int = 0
    var promotedRuleBannerMessage: String? = nil
    var promotedRuleBannerAction: (() -> Void)? = nil
    var isSearchPresented: Bool = false
    var pendingIslandDisclosureKey: String? = nil
    var islandDisclosureNonce: Int = 0
    var pendingToolsDisclosureKey: String? = nil
    var toolsDisclosureNonce: Int = 0
    var pendingAboutDisclosureKey: String? = nil
    var aboutDisclosureNonce: Int = 0

    var currentRoute: SettingsRoute {
        SettingsRoute(
            tab: selectedTab,
            islandScreenSubtab: islandScreenSubtab,
            dataSourcesSubtab: dataSourcesSubtab,
            workshopSubtab: workshopSubtab,
            rulesSubtab: rulesSubtab
        )
    }

    init(
        initialTab: SettingsTab = .islandScreen,
        initialIslandScreenSubtab: IslandScreenSubtab = .notchAndSound,
        initialDataSourcesSubtab: DataSourcesSubtab = .agents,
        initialWorkshopSubtab: HarnessWorkshopSubtab = .costAndHygiene,
        initialRulesSubtab: ApprovalRulesSubtab = .autoGuards
    ) {
        self.selectedTab = initialTab
        self.islandScreenSubtab = initialIslandScreenSubtab
        self.dataSourcesSubtab = initialDataSourcesSubtab
        self.workshopSubtab = initialWorkshopSubtab
        self.rulesSubtab = initialRulesSubtab
    }

    func requestScroll(to targetId: String) {
        scrollTargetId = targetId
        scrollTargetNonce &+= 1
    }

    func toggleSearch() {
        isSearchPresented.toggle()
    }

    func presentSearch() {
        isSearchPresented = true
    }

    func dismissSearch() {
        isSearchPresented = false
    }

    func requestIslandDisclosure(_ key: String) {
        pendingIslandDisclosureKey = key
        islandDisclosureNonce &+= 1
    }

    func consumePendingIslandDisclosure() -> String? {
        defer { pendingIslandDisclosureKey = nil }
        return pendingIslandDisclosureKey
    }

    func requestToolsDisclosure(_ key: String) {
        pendingToolsDisclosureKey = key
        toolsDisclosureNonce &+= 1
    }

    func consumePendingToolsDisclosure() -> String? {
        defer { pendingToolsDisclosureKey = nil }
        return pendingToolsDisclosureKey
    }

    func requestAboutDisclosure(_ key: String) {
        pendingAboutDisclosureKey = key
        aboutDisclosureNonce &+= 1
    }

    func consumePendingAboutDisclosure() -> String? {
        defer { pendingAboutDisclosureKey = nil }
        return pendingAboutDisclosureKey
    }

    func openAuditCenter(subtab: HarnessWorkshopSubtab = .hygieneAudit) {
        selectedTab = .savingsAndCleanup
        workshopSubtab = subtab
        focusedPlaybookId = nil
        focusedSourceId = nil
        requestScroll(to: "settingsTopAnchor")
    }

    func showPromotedRuleBanner(_ message: String, onOpenActiveRules: @escaping () -> Void) {
        promotedRuleBannerMessage = message
        promotedRuleBannerAction = onOpenActiveRules
    }

    func dismissPromotedRuleBanner() {
        promotedRuleBannerMessage = nil
        promotedRuleBannerAction = nil
    }

    func requestExpandRetrospective() {
        pendingExpandRetrospective = true
        expandRetrospectiveNonce &+= 1
    }

    func consumePendingExpandRetrospective() -> Bool {
        let staticFlag = Self.consumePendingExpandRetrospective()
        let instanceFlag = pendingExpandRetrospective
        pendingExpandRetrospective = false
        return instanceFlag || staticFlag
    }

    func navigate(
        to tab: SettingsTab,
        workshopSubtab: HarnessWorkshopSubtab? = nil,
        scrollToTop: Bool = true
    ) {
        selectedTab = tab
        if let workshopSubtab {
            self.workshopSubtab = workshopSubtab
        }
        focusedPlaybookId = nil
        focusedSourceId = nil
        if scrollToTop {
            requestScroll(to: "settingsTopAnchor")
        }
    }

    func selectIslandScreenSubtab(_ subtab: IslandScreenSubtab) {
        let changed = islandScreenSubtab != subtab
        islandScreenSubtab = subtab
        if changed {
            requestScroll(to: "settingsTopAnchor")
        }
    }

    func selectDataSourcesSubtab(_ subtab: DataSourcesSubtab) {
        dataSourcesSubtab = subtab
        if subtab != .agents {
            focusedSourceId = nil
        }
    }

    func selectWorkshopSubtab(_ subtab: HarnessWorkshopSubtab) {
        workshopSubtab = subtab
        if subtab != .rulesAndCleanup {
            focusedPlaybookId = nil
        }
    }

    func selectRulesSubtab(_ subtab: ApprovalRulesSubtab) {
        selectedTab = .rulesAndAudit
        rulesSubtab = subtab
        focusedPlaybookId = nil
        focusedSourceId = nil
    }

    func openRulesCleanup(filter: RulesCleanupTopFilter = .unused) {
        selectedTab = .savingsAndCleanup
        workshopSubtab = filter.targetWorkshopSubtab
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingRulesCleanupFilter = filter
        rulesCleanupFilterNonce &+= 1
        requestScroll(to: "settingsTopAnchor")
    }

    func stageRulesCleanupFilter(_ filter: RulesCleanupTopFilter) {
        pendingRulesCleanupFilter = filter
        rulesCleanupFilterNonce &+= 1
    }

    func consumePendingRulesCleanupFilter() -> RulesCleanupTopFilter? {
        if let instance = pendingRulesCleanupFilter {
            pendingRulesCleanupFilter = nil
            _ = Self.consumePendingRulesCleanupFilter()
            return instance
        }
        return Self.consumePendingRulesCleanupFilter()
    }

    func openPolicyRuleDraft(_ draft: PolicyRulePrefillDraft) {
        selectedTab = .rulesAndAudit
        rulesSubtab = .customRules
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = draft
        pendingInspectPolicyArtifact = nil
        pendingInspectPolicyRuleId = nil
        pendingCodeRuleDraft = nil
        pendingInspectCodeRuleId = nil
        pendingDeliveryContractDraft = nil
        pendingInspectDeliveryContractId = nil
        policyRuleHandoffNonce &+= 1
        requestScroll(to: "vigil-add-rule-form")
    }

    func inspectPolicyGuardArtifact(_ item: ManagedArtifactItem) {
        selectedTab = .rulesAndAudit
        rulesSubtab = .customRules
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = item
        pendingInspectPolicyRuleId = nil
        pendingCodeRuleDraft = nil
        pendingInspectCodeRuleId = nil
        pendingDeliveryContractDraft = nil
        pendingInspectDeliveryContractId = nil
        policyRuleHandoffNonce &+= 1
        requestScroll(to: "user-rules-section")
    }

    func openPersistedPolicyRule(_ ruleId: String) {
        let clean = ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        selectedTab = .rulesAndAudit
        rulesSubtab = .customRules
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = nil
        pendingInspectPolicyRuleId = clean
        pendingCodeRuleDraft = nil
        pendingInspectCodeRuleId = nil
        pendingDeliveryContractDraft = nil
        pendingInspectDeliveryContractId = nil
        policyRuleHandoffNonce &+= 1
        requestScroll(to: "policy-rule-\(clean)")
    }

    func openCodeRuleDraft(_ draft: CodeRulePrefillDraft) {
        selectedTab = .rulesAndAudit
        rulesSubtab = .customRules
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = nil
        pendingInspectPolicyRuleId = nil
        pendingCodeRuleDraft = draft
        pendingInspectCodeRuleId = nil
        pendingDeliveryContractDraft = nil
        pendingInspectDeliveryContractId = nil
        policyRuleHandoffNonce &+= 1
        requestScroll(to: "vigil-add-code-rule-form")
    }

    func openPersistedCodeRule(_ ruleId: String) {
        let clean = ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        selectedTab = .rulesAndAudit
        rulesSubtab = .customRules
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = nil
        pendingInspectPolicyRuleId = nil
        pendingCodeRuleDraft = nil
        pendingInspectCodeRuleId = clean
        pendingDeliveryContractDraft = nil
        pendingInspectDeliveryContractId = nil
        policyRuleHandoffNonce &+= 1
        requestScroll(to: "policy-code-rule-\(clean)")
    }

    func openDeliveryContractDraft(_ draft: DeliveryContractPrefillDraft) {
        selectedTab = .rulesAndAudit
        rulesSubtab = .customRules
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = nil
        pendingInspectPolicyRuleId = nil
        pendingCodeRuleDraft = nil
        pendingInspectCodeRuleId = nil
        pendingDeliveryContractDraft = draft
        pendingInspectDeliveryContractId = nil
        policyRuleHandoffNonce &+= 1
        requestScroll(to: "vigil-add-delivery-contract-form")
    }

    func openPersistedDeliveryContract(_ ruleId: String) {
        let clean = ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        selectedTab = .rulesAndAudit
        rulesSubtab = .customRules
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = nil
        pendingInspectPolicyRuleId = nil
        pendingCodeRuleDraft = nil
        pendingInspectCodeRuleId = nil
        pendingDeliveryContractDraft = nil
        pendingInspectDeliveryContractId = clean
        policyRuleHandoffNonce &+= 1
        requestScroll(to: "policy-delivery-contract-\(clean)")
    }

    func consumePendingPolicyRuleDraft() -> PolicyRulePrefillDraft? {
        defer { pendingPolicyRuleDraft = nil }
        return pendingPolicyRuleDraft
    }

    func consumePendingInspectPolicyArtifact() -> ManagedArtifactItem? {
        defer { pendingInspectPolicyArtifact = nil }
        return pendingInspectPolicyArtifact
    }

    func consumePendingInspectPolicyRuleId() -> String? {
        defer { pendingInspectPolicyRuleId = nil }
        return pendingInspectPolicyRuleId
    }

    func consumePendingCodeRuleDraft() -> CodeRulePrefillDraft? {
        defer { pendingCodeRuleDraft = nil }
        return pendingCodeRuleDraft
    }

    func consumePendingInspectCodeRuleId() -> String? {
        defer { pendingInspectCodeRuleId = nil }
        return pendingInspectCodeRuleId
    }

    func consumePendingDeliveryContractDraft() -> DeliveryContractPrefillDraft? {
        defer { pendingDeliveryContractDraft = nil }
        return pendingDeliveryContractDraft
    }

    func consumePendingInspectDeliveryContractId() -> String? {
        defer { pendingInspectDeliveryContractId = nil }
        return pendingInspectDeliveryContractId
    }

    func focusPlaybook(_ playbookId: String?) {
        selectedTab = .savingsAndCleanup
        workshopSubtab = .rulesAndCleanup
        focusedSourceId = nil
        focusedPlaybookId = playbookId
        focusedPlaybookNonce &+= 1
        if let id = playbookId, !id.isEmpty {
            requestScroll(to: "playbook-\(id)")
        } else {
            requestScroll(to: "vigil-soft-habits-section")
        }
    }

    func openExperienceDistill() {
        selectedTab = .savingsAndCleanup
        focusedPlaybookId = nil
        focusedSourceId = nil
        workshopSubtab = .rulesAndCleanup
        stageRulesCleanupFilter(.pendingReview)
        requestExpandRetrospective()
        requestScroll(to: "settingsTopAnchor")
    }

    func openAiUsageAudit() {
        selectedTab = .toolsAndRuntime
        dataSourcesSubtab = .models
        focusedPlaybookId = nil
        focusedSourceId = nil
        highlightedAiUsageAuditNonce &+= 1
        requestScroll(to: Self.aiUsageAuditAnchorId)
    }

    func openContextPolicySettings() {
        selectedTab = .toolsAndRuntime
        dataSourcesSubtab = .agents
        focusedPlaybookId = nil
        focusedSourceId = nil
        highlightedContextPolicyNonce &+= 1
        requestScroll(to: Self.contextPolicyAnchorId)
    }

    func focusAgentSource(_ sourceId: String?) {
        selectedTab = .toolsAndRuntime
        dataSourcesSubtab = .agents
        focusedPlaybookId = nil
        focusedSourceId = sourceId
        focusedSourceNonce &+= 1
        if let id = sourceId, !id.isEmpty {
            requestScroll(to: "agent-source-\(id)")
        } else {
            requestScroll(to: "settingsTopAnchor")
        }
    }

    private func applyRoute(_ route: SettingsRoute) {
        selectedTab = route.tab
        islandScreenSubtab = route.islandScreenSubtab
        dataSourcesSubtab = route.dataSourcesSubtab
        workshopSubtab = route.workshopSubtab
        rulesSubtab = route.rulesSubtab
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = nil
        pendingInspectPolicyRuleId = nil
        pendingCodeRuleDraft = nil
        pendingInspectCodeRuleId = nil
        pendingDeliveryContractDraft = nil
        pendingInspectDeliveryContractId = nil
        pendingRulesCleanupFilter = nil
    }
}

enum SettingsTab: String, CaseIterable, Identifiable, Sendable {
    case islandScreen
    case rulesAndAudit
    case savingsAndCleanup
    case toolsAndRuntime
    case about

    static let configTabs: [SettingsTab] = [
        .islandScreen,
        .rulesAndAudit,
        .toolsAndRuntime,
    ]

    static let observeTabs: [SettingsTab] = [
        .savingsAndCleanup,
    ]

    static let primaryTabs: [SettingsTab] = [
        .islandScreen,
        .rulesAndAudit,
        .toolsAndRuntime,
        .savingsAndCleanup,
    ]

    var id: String { rawValue }

    var title: String {
        switch self {
        case .islandScreen: return "灵动岛与提醒"
        case .rulesAndAudit: return "防误操作与规则"
        case .toolsAndRuntime: return "AI 工具与运行策略"
        case .savingsAndCleanup: return "审计与成效中心"
        case .about: return "系统与关于"
        }
    }

    var icon: String {
        switch self {
        case .islandScreen: return "bell"
        case .rulesAndAudit: return "checkmark.shield"
        case .toolsAndRuntime: return "cpu"
        case .savingsAndCleanup: return "chart.bar.xaxis"
        case .about: return "slider.horizontal.3"
        }
    }
}

private struct VigilEmbedInScrollViewKey: EnvironmentKey {
    static let defaultValue: Bool = true
}

private struct VigilSettingsNavigationKey: EnvironmentKey {
    static let defaultValue: SettingsNavigationModel? = nil
}

extension EnvironmentValues {
    var vigilEmbedInScrollView: Bool {
        get { self[VigilEmbedInScrollViewKey.self] }
        set { self[VigilEmbedInScrollViewKey.self] = newValue }
    }

    var vigilSettingsNavigation: SettingsNavigationModel? {
        get { self[VigilSettingsNavigationKey.self] }
        set { self[VigilSettingsNavigationKey.self] = newValue }
    }
}

struct SettingsView: View {
    let store: PulseStore
    let accessibilityMonitor: AccessibilityTrustMonitor
    let loginItemModel: LoginItemStatusModel
    let navigation: SettingsNavigationModel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilEmbedInScrollView) private var embedInScrollView
    @Namespace private var sidebarNavNamespace

    @State private var scrollToTopNonce: Int = 0

    init(
        store: PulseStore,
        accessibilityMonitor: AccessibilityTrustMonitor,
        loginItemModel: LoginItemStatusModel,
        navigation: SettingsNavigationModel
    ) {
        self.store = store
        self.accessibilityMonitor = accessibilityMonitor
        self.loginItemModel = loginItemModel
        self.navigation = navigation
    }

    init(
        store: PulseStore,
        accessibilityMonitor: AccessibilityTrustMonitor,
        loginItemModel: LoginItemStatusModel,
        initialTab: SettingsTab = .islandScreen,
        initialWorkshopSubtab: HarnessWorkshopSubtab = .costAndHygiene
    ) {
        self.init(
            store: store,
            accessibilityMonitor: accessibilityMonitor,
            loginItemModel: loginItemModel,
            navigation: SettingsNavigationModel(
                initialTab: initialTab,
                initialWorkshopSubtab: initialWorkshopSubtab
            )
        )
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            HStack(spacing: 0) {
                SettingsSidebarView(
                    store: store,
                    navigation: navigation,
                    scrollToTopNonce: $scrollToTopNonce
                )
                    .frame(width: VigilSettingsTheme.sidebarWidth)

                Rectangle()
                    .fill(VigilSettingsTheme.sectionDivider)
                    .frame(width: 1)

                contentPane
                    .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
                    .clipped()
                    .overlay(alignment: .bottom) {
                        VStack(spacing: 8) {
                            if let bannerMessage = navigation.promotedRuleBannerMessage,
                               !bannerMessage.isEmpty {
                                SettingsPromotedRuleBannerOverlayView(
                                    message: bannerMessage,
                                    onOpenActiveRules: {
                                        let action = navigation.promotedRuleBannerAction
                                        navigation.dismissPromotedRuleBanner()
                                        action?()
                                    },
                                    onDismiss: {
                                        navigation.dismissPromotedRuleBanner()
                                    }
                                )
                                .transition(.opacity)
                            }
                            SettingsToastOverlayView(store: store, reduceMotion: reduceMotion)
                        }
                        .padding(.bottom, 16)
                        .animation(
                            reduceMotion ? nil : VigilSettingsMotion.stateChange,
                            value: navigation.promotedRuleBannerMessage
                        )
                    }
            }

            if navigation.isSearchPresented {
                SettingsSearchOverlayView(navigation: navigation)
                    .zIndex(100)
            }
        }
        .environment(\.vigilSettingsNavigation, navigation)
        .onAppear {
            SettingsNavigationModel.registerActive(navigation)
            applyPendingWorkshopSubtabIfNeeded()
            applyPendingDataSourcesSubtabIfNeeded()
            applyPendingRulesSubtabIfNeeded()
            applyPendingRulesDraftIfNeeded()
            applyPendingInspectPolicyRuleIfNeeded()
            applyPendingScrollTargetIfNeeded()
        }
        .onDisappear {
            SettingsNavigationModel.unregisterActive(navigation)
        }
        .onChange(of: navigation.selectedTab) { _, nextTab in
            if nextTab == .savingsAndCleanup {
                applyPendingWorkshopSubtabIfNeeded()
            } else if nextTab == .toolsAndRuntime {
                applyPendingDataSourcesSubtabIfNeeded()
            } else if nextTab == .rulesAndAudit {
                applyPendingRulesSubtabIfNeeded()
                applyPendingRulesDraftIfNeeded()
                applyPendingInspectPolicyRuleIfNeeded()
            }
            applyPendingScrollTargetIfNeeded()
        }
        .frame(minWidth: 840, minHeight: 580)
        .background(VigilSettingsTheme.contentBackground)
        .preferredColorScheme(.dark)
        .focusEffectDisabled()
    }

    private func applyPendingWorkshopSubtabIfNeeded() {
        guard navigation.selectedTab == .savingsAndCleanup else { return }
        if let subtab = SettingsNavigationModel.consumePendingWorkshopSubtab() {
            navigation.selectWorkshopSubtab(subtab)
        }
        if let cleanupFilter = SettingsNavigationModel.consumePendingRulesCleanupFilter() {
            navigation.selectWorkshopSubtab(cleanupFilter.targetWorkshopSubtab)
            navigation.stageRulesCleanupFilter(cleanupFilter)
        }
    }

    private func applyPendingRulesSubtabIfNeeded() {
        guard navigation.selectedTab == .rulesAndAudit,
              let subtab = SettingsNavigationModel.consumePendingRulesSubtab() else {
            return
        }
        navigation.selectRulesSubtab(subtab)
    }

    private func applyPendingDataSourcesSubtabIfNeeded() {
        guard navigation.selectedTab == .toolsAndRuntime else { return }
        if let subtab = SettingsNavigationModel.consumePendingDataSourcesSubtab() {
            navigation.selectDataSourcesSubtab(subtab)
        }
        if SettingsNavigationModel.consumePendingAiUsageAuditHighlight() {
            navigation.highlightedAiUsageAuditNonce &+= 1
        }
        if SettingsNavigationModel.consumePendingContextPolicyHighlight() {
            navigation.highlightedContextPolicyNonce &+= 1
        }
    }

    private func applyPendingScrollTargetIfNeeded() {
        if let targetId = SettingsNavigationModel.consumePendingScrollTarget() {
            navigation.requestScroll(to: targetId)
        }
    }

    private struct SettingsToastOverlayView: View {
        let store: PulseStore
        let reduceMotion: Bool

        var body: some View {
            ZStack {
                if let message = store.toastMessage, !message.isEmpty {
                    Text(message)
                        .font(NotchTypography.rowPrimaryStrong)
                        .foregroundStyle(PulsePalette.primaryText)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.elevatedSurface.opacity(0.96))
                        )
                        .overlay(
                            Capsule(style: .continuous)
                                .stroke(Color.white.opacity(0.22), lineWidth: 1)
                        )
                        .shadow(color: Color.black.opacity(0.55), radius: 8, x: 0, y: 3)
                        .padding(.horizontal, 20)
                        .transition(.opacity)
                        .allowsHitTesting(false)
                }
            }
            .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: store.toastMessage)
        }
    }

    private struct SettingsPromotedRuleBannerOverlayView: View {
        let message: String
        let onOpenActiveRules: () -> Void
        let onDismiss: () -> Void

        var body: some View {
            HStack(spacing: 10) {
                Image(systemName: "checkmark.circle.fill")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(PulsePalette.emerald)

                Text(message)
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.pageTitle)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Button(action: onOpenActiveRules) {
                    Text("→ 查看生效中规则")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(PulsePalette.emerald)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.emerald.opacity(0.16))
                        )
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()

                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: 20, height: 20)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .accessibilityLabel("关闭提示")
            }
            .padding(.leading, 14)
            .padding(.trailing, 8)
            .padding(.vertical, 7)
            .background(
                ZStack {
                    Capsule(style: .continuous)
                        .fill(VigilSettingsTheme.groupBackground)
                    Capsule(style: .continuous)
                        .fill(PulsePalette.emerald.opacity(0.14))
                }
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(PulsePalette.emerald.opacity(0.45), lineWidth: 1)
            )
            .shadow(color: Color.black.opacity(0.45), radius: 8, x: 0, y: 3)
            .padding(.horizontal, 20)
        }
    }

    private func applyPendingRulesDraftIfNeeded() {
        guard navigation.selectedTab == .rulesAndAudit else { return }
        if let draft = SettingsNavigationModel.consumePendingPolicyRuleDraftRequest() {
            navigation.openPolicyRuleDraft(draft)
        } else if let codeDraft = SettingsNavigationModel.consumePendingCodeRuleDraftRequest() {
            navigation.openCodeRuleDraft(codeDraft)
        }
    }

    private func applyPendingInspectPolicyRuleIfNeeded() {
        guard navigation.selectedTab == .rulesAndAudit,
              let ruleId = SettingsNavigationModel.consumePendingInspectPolicyRuleId() else {
            return
        }
        navigation.openPersistedPolicyRule(ruleId)
    }

    // MARK: - 右侧内容区

    @ViewBuilder
    private var contentPane: some View {
        let paneContent = VStack(alignment: .leading, spacing: 0) {
            switch navigation.selectedTab {
            case .islandScreen:
                IslandScreenSettingsTab(store: store, navigation: navigation)
            case .rulesAndAudit:
                RulesAndAuditView(
                    store: store,
                    navigation: navigation,
                    accessibilityMonitor: accessibilityMonitor
                )
            case .savingsAndCleanup:
                HarnessWorkshopView(store: store, navigation: navigation)
            case .toolsAndRuntime:
                DataSourcesSettingsTab(
                    store: store,
                    loginItemModel: loginItemModel,
                    navigation: navigation
                )
            case .about:
                AboutSettingsTab(
                    store: store,
                    accessibilityMonitor: accessibilityMonitor,
                    loginItemModel: loginItemModel,
                    navigation: navigation
                )
            }
        }
        .padding(.horizontal, 24)
        .padding(.top, embedInScrollView ? 2 : 10)
        .padding(.bottom, 32)
        .frame(minWidth: 0, maxWidth: VigilSettingsTheme.contentMaxWidth, alignment: .leading)

        Group {
            if embedInScrollView {
                ScrollViewReader { proxy in
                    ScrollView(.vertical, showsIndicators: true) {
                        VStack(alignment: .center, spacing: 0) {
                            Color.clear
                                .frame(height: 0)
                                .id("settingsTopAnchor")

                            paneContent
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .background(
                            SettingsScrollViewTopStabilizer(
                                programmaticScrollNonce: scrollToTopNonce &+ navigation.scrollTargetNonce
                            )
                        )
                    }
                    .modifier(VigilTopScrollAnchorModifier())
                    .safeAreaInset(edge: .top, spacing: 0) {
                        VigilSettingsTheme.contentBackground
                            .frame(height: 8)
                            .frame(maxWidth: .infinity)
                            .background(VigilSettingsTheme.contentBackground, ignoresSafeAreaEdges: .top)
                            .overlay(alignment: .top) {
                                LinearGradient(
                                    colors: [
                                        VigilSettingsTheme.contentBackground,
                                        VigilSettingsTheme.contentBackground.opacity(0),
                                    ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                                .frame(height: 10)
                                .offset(y: 8)
                            }
                            .allowsHitTesting(false)
                    }
                    .id(navigation.selectedTab)
                    .onAppear {
                        guard let targetId = navigation.scrollTargetId,
                              targetId != "settingsTopAnchor" else {
                            return
                        }
                        DispatchQueue.main.async {
                            guard navigation.scrollTargetId == targetId else { return }
                            proxy.scrollTo(targetId, anchor: .top)
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
                            guard navigation.scrollTargetId == targetId else { return }
                            proxy.scrollTo(targetId, anchor: .top)
                        }
                    }
                    .onChange(of: scrollToTopNonce) { _, _ in
                        proxy.scrollTo("settingsTopAnchor", anchor: .top)
                    }
                    .onChange(of: navigation.scrollTargetNonce) { _, _ in
                        guard let targetId = navigation.scrollTargetId else { return }
                        DispatchQueue.main.async {
                            proxy.scrollTo(targetId, anchor: .top)
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                            guard navigation.scrollTargetId == targetId else { return }
                            proxy.scrollTo(targetId, anchor: .top)
                        }
                    }
                }
            } else {
                Color.clear
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .overlay(alignment: .top) {
                        paneContent
                            .id(navigation.selectedTab)
                    }
                    .clipped()
            }
        }
        .background(VigilSettingsTheme.contentBackground)
    }
}

private struct VigilTopScrollAnchorModifier: ViewModifier {
    func body(content: Content) -> some View {
        if #available(macOS 15.0, *) {
            content.defaultScrollAnchor(.top)
        } else {
            content
        }
    }
}

/// 顶锚定滚动稳定器：在 ScrollView 的 documentView 高度增减时（例如折叠/展开、
/// 筛选切换、批注回填），保持当前视口距文档顶部的偏移量不变，避免 AppKit 默认
/// 底锚定坐标系或 SwiftUI 二次布局造成突然跳转。
struct SettingsScrollViewTopStabilizer: NSViewRepresentable {
    var programmaticScrollNonce: Int

    static func normalizedTopOffset(
        boundsOriginY: CGFloat,
        clipHeight: CGFloat,
        docHeight: CGFloat,
        isFlipped: Bool,
        topInset: CGFloat = 0,
        bottomInset: CGFloat = 0
    ) -> CGFloat {
        let visibleHeight = max(0, clipHeight - topInset - bottomInset)
        let maxOffset = max(0, docHeight - visibleHeight)
        let rawOffset: CGFloat
        if isFlipped {
            rawOffset = boundsOriginY + topInset
        } else {
            let topOriginY = max(-bottomInset, docHeight + topInset - clipHeight)
            rawOffset = topOriginY - boundsOriginY
        }
        return min(max(0, rawOffset), maxOffset)
    }

    static func originY(
        forTopOffset topOffset: CGFloat,
        clipHeight: CGFloat,
        docHeight: CGFloat,
        isFlipped: Bool,
        topInset: CGFloat = 0,
        bottomInset: CGFloat = 0
    ) -> CGFloat {
        let visibleHeight = max(0, clipHeight - topInset - bottomInset)
        let maxOffset = max(0, docHeight - visibleHeight)
        let clampedTop = min(max(0, topOffset), maxOffset)
        if isFlipped {
            return -topInset + clampedTop
        } else {
            let topOriginY = max(-bottomInset, docHeight + topInset - clipHeight)
            return topOriginY - clampedTop
        }
    }

    /// 关闭 macOS 26（Tahoe）在 `.fullSizeContentView` + 透明标题栏下自动挂入的 `NSScrollPocket`
    /// （内含 5× `CABackdropLayer` + 2× `CAPortalLayer` 实时模糊门户层），彻底消除含输入框/深色卡片页的滚动掉帧。
    /// 通过运行时 `responds(to:)` 动态探测，macOS 14/15 自动无害跳过，零 SDK 版本耦合。
    @MainActor
    static func disableMacOS26ScrollPocketIfPresent(on scrollView: NSScrollView) {
        typealias EdgeMaskSetter = @convention(c) (AnyObject, Selector, UInt) -> Void
        let selectors = [
            NSSelectorFromString("setAllowedPocketEdges:"),
            NSSelectorFromString("setAlwaysShownPocketEdges:"),
        ]
        for selector in selectors where scrollView.responds(to: selector) {
            let imp = scrollView.method(for: selector)
            let setter = unsafeBitCast(imp, to: EdgeMaskSetter.self)
            setter(scrollView, selector, 0)
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(initialProgrammaticScrollNonce: programmaticScrollNonce)
    }

    func makeNSView(context: Context) -> ProbeView {
        let view = ProbeView(frame: .zero)
        view.coordinator = context.coordinator
        context.coordinator.attach(to: view)
        return view
    }

    func updateNSView(_ nsView: ProbeView, context: Context) {
        nsView.coordinator = context.coordinator
        context.coordinator.updateProgrammaticScrollNonce(programmaticScrollNonce)
        context.coordinator.attach(to: nsView)
    }

    static func dismantleNSView(_ nsView: ProbeView, coordinator: Coordinator) {
        nsView.coordinator = nil
        coordinator.detach()
    }

    final class ProbeView: NSView {
        weak var coordinator: Coordinator?

        override var intrinsicContentSize: NSSize { .zero }

        override func hitTest(_ point: NSPoint) -> NSView? {
            nil
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            coordinator?.attach(to: self)
        }

        override func viewDidMoveToSuperview() {
            super.viewDidMoveToSuperview()
            coordinator?.attach(to: self)
        }
    }

    final class Coordinator: NSObject {
        private static let tolerance: CGFloat = 0.5
        private static let programmaticGraceInterval: TimeInterval = 0.2

        private(set) weak var observedScrollView: NSScrollView?
        private(set) weak var observedClipView: NSClipView?
        private(set) weak var observedDocumentView: NSView?
        private weak var lastPocketDisabledWindow: NSWindow?
        private var observerTokens: [NSObjectProtocol] = []

        private(set) var isLiveScrolling: Bool = false
        private var isRestoring: Bool = false
        private var hasInitialized: Bool = false
        private(set) var lastDocumentHeight: CGFloat = 0
        private(set) var lastTopOffset: CGFloat = 0
        private var lastProgrammaticScrollNonce: Int
        private var suppressRestorationUntil: TimeInterval = 0
        private var verificationGeneration: Int = 0

        init(initialProgrammaticScrollNonce: Int = 0) {
            self.lastProgrammaticScrollNonce = initialProgrammaticScrollNonce
            super.init()
        }

        deinit {
            detach()
        }

        func attach(to probeView: NSView) {
            guard let scrollView = probeView.enclosingScrollView,
                  let documentView = scrollView.documentView else {
                return
            }
            let clipView = scrollView.contentView
            let currentWindow = probeView.window
            if observedScrollView === scrollView,
               observedClipView === clipView,
               observedDocumentView === documentView {
                if let currentWindow, lastPocketDisabledWindow !== currentWindow {
                    ensureScrollPocketDisabled(on: scrollView, window: currentWindow)
                }
                return
            }

            detach()

            observedScrollView = scrollView
            observedClipView = clipView
            observedDocumentView = documentView

            ensureScrollPocketDisabled(on: scrollView, window: currentWindow)

            clipView.postsBoundsChangedNotifications = true
            documentView.postsFrameChangedNotifications = true

            let initialHeight = documentView.frame.height
            let insets = clipView.contentInsets
            lastDocumentHeight = initialHeight
            lastTopOffset = SettingsScrollViewTopStabilizer.normalizedTopOffset(
                boundsOriginY: clipView.bounds.origin.y,
                clipHeight: clipView.bounds.height,
                docHeight: initialHeight,
                isFlipped: documentView.isFlipped,
                topInset: insets.top,
                bottomInset: insets.bottom
            )
            hasInitialized = initialHeight > 0

            let center = NotificationCenter.default
            observerTokens = [
                center.addObserver(
                    forName: NSScrollView.willStartLiveScrollNotification,
                    object: scrollView,
                    queue: nil
                ) { [weak self] _ in
                    self?.handleLiveScrollStateChanged(true)
                },
                center.addObserver(
                    forName: NSScrollView.didEndLiveScrollNotification,
                    object: scrollView,
                    queue: nil
                ) { [weak self] _ in
                    self?.handleLiveScrollStateChanged(false)
                },
                center.addObserver(
                    forName: NSView.boundsDidChangeNotification,
                    object: clipView,
                    queue: nil
                ) { [weak self] _ in
                    self?.handleClipBoundsDidChange()
                },
                center.addObserver(
                    forName: NSView.frameDidChangeNotification,
                    object: documentView,
                    queue: nil
                ) { [weak self] _ in
                    self?.handleDocumentFrameDidChange()
                },
            ]
        }

        func detach() {
            let center = NotificationCenter.default
            for token in observerTokens {
                center.removeObserver(token)
            }
            observerTokens.removeAll()
            observedScrollView = nil
            observedClipView = nil
            observedDocumentView = nil
            lastPocketDisabledWindow = nil
            isLiveScrolling = false
            isRestoring = false
            hasInitialized = false
            verificationGeneration &+= 1
        }

        private func ensureScrollPocketDisabled(on scrollView: NSScrollView, window: NSWindow?) {
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    SettingsScrollViewTopStabilizer.disableMacOS26ScrollPocketIfPresent(on: scrollView)
                }
                lastPocketDisabledWindow = window
            }
        }

        func updateProgrammaticScrollNonce(_ nonce: Int) {
            guard nonce != lastProgrammaticScrollNonce else { return }
            lastProgrammaticScrollNonce = nonce
            suppressRestorationUntil = ProcessInfo.processInfo.systemUptime + Self.programmaticGraceInterval
            verificationGeneration &+= 1
            syncSnapshotFromCurrentGeometry()
        }

        private func syncSnapshotFromCurrentGeometry() {
            guard let clipView = observedClipView,
                  let documentView = observedDocumentView else {
                return
            }
            let docHeight = documentView.frame.height
            let insets = clipView.contentInsets
            lastDocumentHeight = docHeight
            lastTopOffset = SettingsScrollViewTopStabilizer.normalizedTopOffset(
                boundsOriginY: clipView.bounds.origin.y,
                clipHeight: clipView.bounds.height,
                docHeight: docHeight,
                isFlipped: documentView.isFlipped,
                topInset: insets.top,
                bottomInset: insets.bottom
            )
            hasInitialized = docHeight > 0
        }

        private func handleLiveScrollStateChanged(_ active: Bool) {
            isLiveScrolling = active
            if active {
                verificationGeneration &+= 1
            } else {
                syncSnapshotFromCurrentGeometry()
            }
        }

        private func handleClipBoundsDidChange() {
            guard !isRestoring,
                  let clipView = observedClipView,
                  let documentView = observedDocumentView else {
                return
            }
            let docHeight = documentView.frame.height
            guard abs(docHeight - lastDocumentHeight) <= Self.tolerance else {
                return
            }
            let insets = clipView.contentInsets
            lastTopOffset = SettingsScrollViewTopStabilizer.normalizedTopOffset(
                boundsOriginY: clipView.bounds.origin.y,
                clipHeight: clipView.bounds.height,
                docHeight: docHeight,
                isFlipped: documentView.isFlipped,
                topInset: insets.top,
                bottomInset: insets.bottom
            )
            lastDocumentHeight = docHeight
        }

        private func handleDocumentFrameDidChange() {
            guard let scrollView = observedScrollView,
                  let clipView = observedClipView,
                  let documentView = observedDocumentView else {
                return
            }
            let newHeight = documentView.frame.height
            let clipHeight = clipView.bounds.height
            let insets = clipView.contentInsets
            let currentTop = SettingsScrollViewTopStabilizer.normalizedTopOffset(
                boundsOriginY: clipView.bounds.origin.y,
                clipHeight: clipHeight,
                docHeight: newHeight,
                isFlipped: documentView.isFlipped,
                topInset: insets.top,
                bottomInset: insets.bottom
            )

            guard hasInitialized else {
                lastDocumentHeight = newHeight
                lastTopOffset = currentTop
                hasInitialized = newHeight > 0
                return
            }

            guard abs(newHeight - lastDocumentHeight) > Self.tolerance else {
                return
            }

            lastDocumentHeight = newHeight

            if isLiveScrolling || ProcessInfo.processInfo.systemUptime < suppressRestorationUntil {
                lastTopOffset = currentTop
                return
            }

            let visibleHeight = max(0, clipHeight - insets.top - insets.bottom)
            let maxOffset = max(0, newHeight - visibleHeight)
            let clampedTop = min(max(0, lastTopOffset), maxOffset)
            lastTopOffset = clampedTop

            let targetOriginY = SettingsScrollViewTopStabilizer.originY(
                forTopOffset: clampedTop,
                clipHeight: clipHeight,
                docHeight: newHeight,
                isFlipped: documentView.isFlipped,
                topInset: insets.top,
                bottomInset: insets.bottom
            )

            if abs(clipView.bounds.origin.y - targetOriginY) > Self.tolerance {
                applyOriginY(targetOriginY, clipView: clipView, scrollView: scrollView)
            }

            verificationGeneration &+= 1
            let generation = verificationGeneration
            let expectedNonce = lastProgrammaticScrollNonce
            let expectedTop = clampedTop
            DispatchQueue.main.async { [weak self] in
                guard let self,
                      self.verificationGeneration == generation,
                      !self.isLiveScrolling,
                      self.lastProgrammaticScrollNonce == expectedNonce,
                      ProcessInfo.processInfo.systemUptime >= self.suppressRestorationUntil,
                      let scrollView = self.observedScrollView,
                      let clipView = self.observedClipView,
                      let documentView = self.observedDocumentView else {
                    return
                }
                let recheckDocHeight = documentView.frame.height
                let recheckClipHeight = clipView.bounds.height
                let recheckInsets = clipView.contentInsets
                let recheckVisibleHeight = max(0, recheckClipHeight - recheckInsets.top - recheckInsets.bottom)
                let recheckClampedTop = min(max(0, expectedTop), max(0, recheckDocHeight - recheckVisibleHeight))
                let recheckTargetOriginY = SettingsScrollViewTopStabilizer.originY(
                    forTopOffset: recheckClampedTop,
                    clipHeight: recheckClipHeight,
                    docHeight: recheckDocHeight,
                    isFlipped: documentView.isFlipped,
                    topInset: recheckInsets.top,
                    bottomInset: recheckInsets.bottom
                )
                if abs(clipView.bounds.origin.y - recheckTargetOriginY) > Self.tolerance {
                    self.applyOriginY(recheckTargetOriginY, clipView: clipView, scrollView: scrollView)
                }
                self.lastDocumentHeight = recheckDocHeight
                self.lastTopOffset = recheckClampedTop
            }
        }

        private func applyOriginY(
            _ targetOriginY: CGFloat,
            clipView: NSClipView,
            scrollView: NSScrollView
        ) {
            isRestoring = true
            defer { isRestoring = false }
            clipView.setBoundsOrigin(NSPoint(x: clipView.bounds.origin.x, y: targetOriginY))
            scrollView.reflectScrolledClipView(clipView)
        }
    }
}

private struct VigilSidebarLinksRow: View {
    @State private var isHoveringRepo = false
    @State private var isHoveringIssue = false

    private static let githubRepoURL = URL(string: "https://github.com/cheney12138/vigil")!
    private static let githubIssueURL = URL(string: "https://github.com/cheney12138/vigil/issues/new")!

    var body: some View {
        let shortVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"

        HStack(spacing: 6) {
            Text("v\(shortVersion)")
                .font(VigilSettingsTypography.code)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.metaText)

            Spacer(minLength: 4)

            Button {
                NSWorkspace.shared.open(Self.githubRepoURL)
            } label: {
                Text("GitHub")
                    .font(VigilSettingsTypography.captionMedium)
                    .lineLimit(1)
                    .foregroundStyle(isHoveringRepo ? PulsePalette.sky : VigilSettingsTheme.metaText)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { isHoveringRepo = $0 }
            .help("在浏览器打开 Vigil GitHub 开源仓库")

            Text("·")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.regexText)

            Button {
                NSWorkspace.shared.open(Self.githubIssueURL)
            } label: {
                HStack(spacing: 3) {
                    Text("提 Issue")
                        .font(VigilSettingsTypography.captionMedium)
                        .lineLimit(1)
                    Image(systemName: "arrow.up.right")
                        .font(VigilSettingsTypography.captionStrong)
                }
                .foregroundStyle(isHoveringIssue ? PulsePalette.sky : VigilSettingsTheme.metaText)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { isHoveringIssue = $0 }
            .help("前往 GitHub 提交问题或建议（cheney12138/vigil）")
        }
    }
}

// MARK: - Tab 1: 灵动岛与提醒

enum HoverExpandMergedOption: Hashable, CaseIterable, Identifiable {
    case off
    case delay(HoverDelayPreset)

    static let allCases: [HoverExpandMergedOption] = [.off] + HoverDelayPreset.allCases.map(Self.delay)

    var id: Self { self }

    var title: String {
        switch self {
        case .off:
            return "关闭"
        case .delay(let preset):
            return "\(preset.milliseconds)ms"
        }
    }

    @MainActor
    static func current(from store: PulseStore) -> HoverExpandMergedOption {
        store.hoverToExpandEnabled ? .delay(store.hoverExpandDelayPreset) : .off
    }

    @MainActor
    static func apply(_ option: HoverExpandMergedOption, to store: PulseStore) {
        switch option {
        case .off:
            store.setHoverToExpandEnabled(false)
        case .delay(let preset):
            store.setHoverExpandDelayPreset(preset)
            store.setHoverToExpandEnabled(true)
        }
    }
}

enum CompletionPeekMergedOption: Hashable, CaseIterable, Identifiable {
    case off
    case duration(PeekDurationPreset)

    static let allCases: [CompletionPeekMergedOption] = [.off] + PeekDurationPreset.allCases.map(Self.duration)

    var id: Self { self }

    var title: String {
        switch self {
        case .off:
            return "关闭"
        case .duration(.brief):
            return "1.2s"
        case .duration(.standard):
            return "1.85s"
        case .duration(.lingering):
            return "3.0s"
        }
    }

    @MainActor
    static func current(from store: PulseStore) -> CompletionPeekMergedOption {
        store.completionPeekEnabled ? .duration(store.completionPeekDurationPreset) : .off
    }

    @MainActor
    static func apply(_ option: CompletionPeekMergedOption, to store: PulseStore) {
        switch option {
        case .off:
            store.setCompletionPeekEnabled(false)
        case .duration(let preset):
            store.setCompletionPeekDurationPreset(preset)
            store.setCompletionPeekEnabled(true)
        }
    }
}

struct IslandScreenSettingsTab: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showPreviewToast = false
    @State private var previewResetTask: Task<Void, Never>?
    @State private var isTopbarDisclosureExpanded = false
    @State private var isSoundDisclosureExpanded = false
    @State private var isOpticalEyesDisclosureExpanded = false
    @State private var isRemoteNotifyDisclosureExpanded = false

    @AppStorage(VigilWindowPreferenceKeys.hideInFullscreen)
    private var hideInFullscreen: Bool = true
    @AppStorage(VigilWindowPreferenceKeys.menuBarIconAvoidance)
    private var menuBarIconAvoidance: Bool = true
    @AppStorage(VigilSoundPreferenceKeys.enabled)
    private var soundEnabled: Bool = VigilSoundDefaults.enabled
    @AppStorage(VigilSoundPreferenceKeys.volume)
    private var soundVolume: Double = Double(VigilSoundDefaults.volume)
    @AppStorage(VigilSoundPreferenceKeys.approvalEnabled)
    private var approvalSoundEnabled: Bool = true
    @AppStorage(VigilSoundPreferenceKeys.completionEnabled)
    private var completionSoundEnabled: Bool = true
    @AppStorage(VigilSoundPreferenceKeys.alertEnabled)
    private var alertSoundEnabled: Bool = true
    @AppStorage(VigilSoundPreferenceKeys.muteWhenAway)
    private var muteWhenAway: Bool = VigilSoundDefaults.muteWhenAway
    @AppStorage(VigilSoundPreferenceKeys.quietHoursEnabled)
    private var quietHoursEnabled: Bool = VigilSoundDefaults.quietHoursEnabled

    private var enabledSoundEventCount: Int {
        [approvalSoundEnabled, completionSoundEnabled, alertSoundEnabled].filter { $0 }.count
    }

    private var soundFineTuneSummary: String {
        var parts = ["已完成 / 待审批 / 告警 \(enabledSoundEventCount)/3"]
        if !store.commandSloOverrides.isEmpty {
            parts.append("\(store.commandSloOverrides.count) 条免打扰")
        }
        if muteWhenAway {
            parts.append("锁屏静音")
        }
        if quietHoursEnabled {
            parts.append("夜间勿扰")
        }
        return parts.joined(separator: " · ")
    }

    private var advancedDisplaySummary: String {
        "保留 \(store.completedTabRetentionPreset.title) · 上限 \(store.maxWorkspaceTabsPreset.title)"
    }

    private var opticalEyesSummary: String {
        "\(store.opticalEyeRenderEngine.title) · 视线跟随\(store.opticalEyesGazeEnabled ? "已开启" : "已关闭")"
    }

    private var isRemoteNotifyEnabled: Bool {
        store.remoteNotifyConfig.enabled
            || store.remoteNotifyConfig.macosLocalNotificationsEnabled
            || store.remoteNotifyConfig.resolvedDingtalkStream.enabled
    }

    var body: some View {
        SettingsPageHeader(
            title: "灵动岛与提醒",
            subtitle: "配置顶部灵动岛的停靠形态、交互触发与任务完成提醒方式。"
        )

        // L1 Card 1: 基础外观与交互（4 条平铺行）
        VigilSettingsSection("基础外观与交互", isFirst: true) {
            VigilSettingsRow(
                title: "停靠位置与形态",
                description: "选择贴合屏幕顶部刘海或独立悬浮胶囊形态"
            ) {
                VigilSegmentedPicker(
                    options: WindowFormFactor.allCases,
                    selection: store.windowFormFactor,
                    titleForOption: \.title,
                    expands: false
                ) { mode in
                    store.setWindowFormFactor(mode)
                }
                .accessibilityLabel("停靠位置与形态")
            }

            VigilSettingsDivider()

            if store.windowFormFactor == .notch {
                VigilSettingsRow(
                    title: "多屏跟随鼠标 / 屏幕位置",
                    description: store.screenPlacementMode.summary
                ) {
                    VigilSegmentedPicker(
                        options: ScreenPlacementMode.allCases,
                        selection: store.screenPlacementMode,
                        titleForOption: \.title,
                        expands: false
                    ) { mode in
                        store.setScreenPlacementMode(mode)
                    }
                    .accessibilityLabel("屏幕停靠位置")
                }
            } else {
                VigilSettingsRow(
                    title: "窗口位置与置顶",
                    description: "悬浮在其他应用窗口上方，按显示器自动记忆停靠位置"
                ) {
                    HStack(spacing: 10) {
                        VigilActionButton(
                            title: "重置位置",
                            icon: "arrow.counterclockwise",
                            tone: .neutral,
                            compact: true
                        ) {
                            store.requestResetFloatingWindowPosition()
                        }
                        VigilAnimatedToggle(
                            isOn: store.floatingWindowAlwaysOnTop,
                            accessibilityTitle: "始终置顶显示"
                        ) { enabled in
                            store.setFloatingWindowAlwaysOnTop(enabled)
                        }
                    }
                }
            }

            VigilSettingsDivider()

            if store.windowFormFactor == .notch {
                VigilSettingsRow(
                    title: "展开与交互方式",
                    description: "查看当前运行中 Agent 详情与快捷审批的操作方式"
                ) {
                    VigilSegmentedPicker(
                        options: HoverExpandMergedOption.allCases,
                        selection: HoverExpandMergedOption.current(from: store),
                        titleForOption: \.title,
                        expands: false
                    ) { option in
                        HoverExpandMergedOption.apply(option, to: store)
                    }
                    .accessibilityLabel("展开与交互方式")
                }
            } else {
                VigilSettingsRow(
                    title: "展开与交互方式",
                    description: store.floatingBarExpandGesture.summary
                ) {
                    VigilSegmentedPicker(
                        options: FloatingBarExpandGesture.allCases,
                        selection: store.floatingBarExpandGesture,
                        titleForOption: \.title,
                        expands: false
                    ) { gesture in
                        store.setFloatingBarExpandGesture(gesture)
                    }
                    .accessibilityLabel("展开与交互方式")
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "任务完成与授权提醒",
                description: "任务结束或需要授权确认时播放轻量提示音"
            ) {
                HStack(spacing: 12) {
                    if soundEnabled {
                        HStack(spacing: 6) {
                            Image(systemName: soundVolume <= 0.01 ? "speaker.slash" : "speaker.wave.2")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(Color.white.opacity(0.62))
                                .frame(width: 14)

                            Slider(value: $soundVolume, in: 0...1, step: 0.05)
                                .frame(width: 96)
                                .tint(PulsePalette.sky)
                                .accessibilityLabel("提示音量")

                            Text("\(Int((soundVolume * 100).rounded()))%")
                                .font(VigilSettingsTypography.codeMedium)
                                .monospacedDigit()
                                .foregroundStyle(Color.white.opacity(0.72))
                                .frame(width: 34, alignment: .trailing)
                        }
                    }

                    VigilAnimatedToggle(
                        isOn: soundEnabled,
                        accessibilityTitle: "任务完成与授权提醒提示音"
                    ) { enabled in
                        soundEnabled = enabled
                    }
                }
            }
        }

        // L2 Card 2: 进阶与远程提醒（按需展开）
        VigilSettingsSection("进阶与远程提醒（按需展开）") {
            VigilDisclosureRow(
                title: "顶栏任务显示与留存",
                summary: advancedDisplaySummary,
                isExpanded: $isTopbarDisclosureExpanded
            ) {
                topbarRetentionContent
            }

            VigilSettingsDivider()

            VigilDisclosureRow(
                title: "细分事件音效与免打扰命令",
                summary: soundFineTuneSummary,
                isExpanded: $isSoundDisclosureExpanded
            ) {
                eventSoundsAndSloContent
            }

            VigilSettingsDivider()

            VigilDisclosureRow(
                title: "光学眼眸外观",
                summary: opticalEyesSummary,
                isExpanded: $isOpticalEyesDisclosureExpanded
            ) {
                opticalEyesContent
            }

            VigilSettingsDivider()

            VigilDisclosureRow(
                title: "离桌远程通知（钉钉 / 系统通知）",
                summary: isRemoteNotifyEnabled ? "已开启" : "未开启",
                summaryTint: isRemoteNotifyEnabled ? PulsePalette.emerald : VigilSettingsTheme.rowDescription,
                isExpanded: $isRemoteNotifyDisclosureExpanded
            ) {
                RemoteNotifySettingsSection(store: store, embeddedInDisclosure: true)
            }
        }
        .onAppear {
            applyPendingDisclosureIfNeeded()
        }
        .onChange(of: navigation.islandScreenSubtab) { _, next in
            if next == .remoteNotify {
                isRemoteNotifyDisclosureExpanded = true
            }
        }
        .onChange(of: navigation.islandDisclosureNonce) { _, _ in
            applyPendingDisclosureIfNeeded()
        }
        .onDisappear {
            previewResetTask?.cancel()
            previewResetTask = nil
        }
    }

    private func applyPendingDisclosureIfNeeded() {
        if navigation.islandScreenSubtab == .remoteNotify {
            isRemoteNotifyDisclosureExpanded = true
        }
        guard let key = navigation.consumePendingIslandDisclosure() else { return }
        switch key {
        case "topbarRetention":
            isTopbarDisclosureExpanded = true
        case "eventSounds":
            isSoundDisclosureExpanded = true
        case "opticalEyes":
            isOpticalEyesDisclosureExpanded = true
        case "remoteNotify":
            isRemoteNotifyDisclosureExpanded = true
        default:
            break
        }
    }

    @ViewBuilder
    private var topbarRetentionContent: some View {
        let hideFullscreenTitle = store.windowFormFactor == .floatingWindow
            ? "全屏应用时自动隐藏悬浮窗"
            : "全屏应用时自动隐藏灵动岛"
        VigilSettingsRow(
            title: hideFullscreenTitle,
            description: "看视频或全屏写代码时自动收起，有待处理审批时仍会弹出"
        ) {
            VigilAnimatedToggle(
                isOn: hideInFullscreen,
                accessibilityTitle: hideFullscreenTitle
            ) { enabled in
                hideInFullscreen = enabled
                store.notifyWindowPreferencesChanged()
            }
        }

        VigilSettingsDivider()

        if store.windowFormFactor == .notch {
            VigilSettingsRow(
                title: "常驻钉住面板",
                description: "展开后不自动收起，适合副屏持续监看"
            ) {
                VigilAnimatedToggle(
                    isOn: store.isPinned,
                    accessibilityTitle: "常驻钉住面板"
                ) { pinned in
                    store.setPinned(pinned, showFeedbackToast: false)
                }
            }
        } else {
            VigilSettingsRow(
                title: "边缘磁吸停靠",
                description: "拖动靠近屏幕边缘触发电磁感应吸附；贴左、右侧壁时自动半收为极细磁条"
            ) {
                VigilAnimatedToggle(
                    isOn: store.floatingWindowMagneticSnapEnabled,
                    accessibilityTitle: "边缘磁吸停靠"
                ) { enabled in
                    store.setFloatingWindowMagneticSnapEnabled(enabled)
                }
            }

            VigilSettingsDivider()

            if store.floatingBarExpandGesture == .hover {
                VigilSettingsRow(
                    title: "悬停展开延迟",
                    description: "与灵动岛共享灵敏度；防误触模式可避免光标掠过时意外展开"
                ) {
                    VigilSegmentedPicker(
                        options: HoverDelayPreset.allCases,
                        selection: store.hoverExpandDelayPreset,
                        titleForOption: \.title,
                        expands: false
                    ) { preset in
                        store.setHoverExpandDelayPreset(preset)
                    }
                    .accessibilityLabel("悬停展开延迟")
                }

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "常驻钉住面板",
                    description: "展开后移开光标不自动收起，适合副屏持续监看"
                ) {
                    VigilAnimatedToggle(
                        isOn: store.isPinned,
                        accessibilityTitle: "常驻钉住面板"
                    ) { pinned in
                        store.setPinned(pinned, showFeedbackToast: false)
                    }
                }
            } else {
                VigilSettingsRow(
                    title: "点击外部自动收起为长条",
                    description: "关闭后常驻屏幕适合余光盯盘；开启后点回 IDE 自动卷收"
                ) {
                    VigilAnimatedToggle(
                        isOn: store.floatingWindowAutoShadeOnClickOutside,
                        accessibilityTitle: "点击外部自动收起为长条"
                    ) { enabled in
                        store.setFloatingWindowAutoShadeOnClickOutside(enabled)
                    }
                }
            }
        }

        VigilSettingsDivider()

        VigilSettingsStackedRow(
            title: "已完成任务留存时长",
            tooltip: "已完成任务在顶栏继续留存的空闲时长，超时无新活动后自动移出顶栏。"
        ) {
            VigilSegmentedPicker(
                options: CompletedTabRetentionPreset.allCases,
                selection: store.completedTabRetentionPreset,
                titleForOption: \.title
            ) { preset in
                store.setCompletedTabRetentionPreset(preset)
            }
        }

        VigilSettingsDivider()

        VigilSettingsStackedRow(
            title: "顶栏最多显示任务数",
            tooltip: "默认不限（按上方留存时长自动收起）；设固定数量时，运行中、待确认和已钉住任务始终保留，超出后优先收起最早完成的任务。"
        ) {
            VigilSegmentedPicker(
                options: MaxWorkspaceTabsPreset.allCases,
                selection: store.maxWorkspaceTabsPreset,
                titleForOption: \.title
            ) { preset in
                store.setMaxWorkspaceTabsPreset(preset)
            }
        }

        VigilSettingsDivider()

        ClearCompletedWorkspacesSettingsRow(store: store)

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "卡片上下文用量",
            description: "默认仅显示百分比圆环，悬停可看精确 Token 用量"
        ) {
            VigilSegmentedPicker(
                options: ContextDisplayMode.allCases,
                selection: store.contextDisplayMode,
                titleForOption: \.title,
                expands: false
            ) { option in
                store.setContextDisplayMode(option)
            }
            .accessibilityLabel("卡片上下文用量")
        }

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "卡片显示会话 Token 消耗",
            description: "在状态栏展示当前会话的累计 Token 与估算费用"
        ) {
            VigilAnimatedToggle(
                isOn: store.showSessionTokenUsage,
                accessibilityTitle: "卡片显示会话 Token 消耗"
            ) { enabled in
                store.setShowSessionTokenUsage(enabled)
            }
        }

        if store.windowFormFactor == .notch {
            VigilSettingsDivider()

            VigilSettingsRow(title: "外接屏自动避让菜单栏图标") {
                VigilAnimatedToggle(
                    isOn: menuBarIconAvoidance,
                    accessibilityTitle: "外接屏自动避让菜单栏图标"
                ) { enabled in
                    menuBarIconAvoidance = enabled
                    store.notifyWindowPreferencesChanged()
                }
            }
        }
    }

    @ViewBuilder
    private var eventSoundsAndSloContent: some View {
        VigilSettingsRow(
            title: "需要确认时自动展开",
            description: "关闭后仅在顶栏提示，不自动展开"
        ) {
            VigilAnimatedToggle(
                isOn: store.autoExpandOnApproval,
                accessibilityTitle: "需要确认时自动展开"
            ) { enabled in
                store.setAutoExpandOnApproval(enabled)
            }
        }

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "完成后弹出简要提示",
            description: "后台任务结束时，在灵动岛下方显示结果条"
        ) {
            HStack(spacing: 8) {
                VigilSegmentedPicker(
                    options: CompletionPeekMergedOption.allCases,
                    selection: CompletionPeekMergedOption.current(from: store),
                    titleForOption: \.title,
                    expands: false
                ) { option in
                    CompletionPeekMergedOption.apply(option, to: store)
                    if option == .off {
                        previewResetTask?.cancel()
                        previewResetTask = nil
                        showPreviewToast = false
                    }
                }
                .accessibilityLabel("完成后弹出简要提示")

                VigilActionButton(
                    title: showPreviewToast ? "已预览" : "预览",
                    icon: showPreviewToast ? "checkmark" : "play.fill",
                    tone: showPreviewToast ? .emerald : .accent,
                    compact: true
                ) {
                    triggerPreview()
                }
                .disabled(!store.completionPeekEnabled)
                .opacity(store.completionPeekEnabled ? 1.0 : 0.45)
                .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: store.completionPeekEnabled)
                .accessibilityHint(store.completionPeekEnabled ? "预览完成提示条" : "启用完成后弹出简要提示后可预览")
            }
        }

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "上下文过载时附带换窗建议",
            description: "仅在压缩难腾出空间或连续报错时，于任务完成条底部附带建议，每会话最多一次"
        ) {
            VigilAnimatedToggle(
                isOn: store.hygieneOverloadPeekEnabled,
                accessibilityTitle: "上下文过载时附带换窗建议"
            ) { enabled in
                store.setHygieneOverloadPeekEnabled(enabled)
            }
        }

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "命令卡死提醒灵敏度",
            description: "默认仅在确认死等输入、进程挂起或长时间零推进时提醒，多核重计算不打扰"
        ) {
            VigilSegmentedPicker(
                options: CommandStallSensitivity.allCases,
                selection: store.commandSloSensitivity,
                titleForOption: \.title,
                expands: false
            ) { option in
                store.setCommandStallSensitivity(option)
            }
            .accessibilityLabel("命令卡死提醒灵敏度")
        }

        if !store.commandSloOverrides.isEmpty {
            VigilSettingsDivider()

            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Text("已免打扰命令 (\(store.commandSloOverrides.count))")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(Color.white.opacity(0.88))

                    Spacer(minLength: 8)

                    VigilActionButton(
                        title: "清空",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.removeCommandSloOverride(clearAll: true)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    ForEach(store.commandSloOverrides) { entry in
                        let scopeText: String = {
                            if entry.mode == "whitelist_project" {
                                let projectName = URL(fileURLWithPath: entry.projectKey).lastPathComponent
                                return projectName.isEmpty ? "本项目" : projectName
                            }
                            return "24 小时"
                        }()

                        HStack(spacing: 8) {
                            Text(entry.commandKey)
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(Color.white.opacity(0.86))
                                .lineLimit(1)
                                .truncationMode(.middle)

                            Text(scopeText)
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(PulsePalette.metaText)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(Capsule(style: .continuous).fill(Color.white.opacity(0.08)))
                                .fixedSize()

                            Spacer(minLength: 4)

                            Button {
                                store.removeCommandSloOverride(key: entry.key)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .foregroundStyle(PulsePalette.secondaryText)
                                    .frame(width: 18, height: 18)
                                    .background(Circle().fill(Color.white.opacity(0.06)))
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .help("移除此免打扰规则")
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.04))
                        )
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "待审批 / 待回答",
            tooltip: "有新的权限确认或问答请求首次入队时播放（Glass）。"
        ) {
            HStack(spacing: 10) {
                VigilSoundPreviewButton(event: .approval) {
                    VigilSoundManager.shared.preview(.approval)
                }
                VigilAnimatedToggle(
                    isOn: approvalSoundEnabled,
                    accessibilityTitle: "待审批提示音"
                ) { enabled in
                    approvalSoundEnabled = enabled
                }
            }
        }

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "任务完成",
            tooltip: "并行任务或单次任务完成并弹出提示时播放（Pop）。"
        ) {
            HStack(spacing: 10) {
                VigilSoundPreviewButton(event: .completion) {
                    VigilSoundManager.shared.preview(.completion)
                }
                VigilAnimatedToggle(
                    isOn: completionSoundEnabled,
                    accessibilityTitle: "任务完成提示音"
                ) { enabled in
                    completionSoundEnabled = enabled
                }
            }
        }

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "规则拦截与报错",
            tooltip: "检测到规则拦截、任务卡住或报错时播放，60 秒内不重复响（Basso）。"
        ) {
            HStack(spacing: 10) {
                VigilSoundPreviewButton(event: .alert) {
                    VigilSoundManager.shared.preview(.alert)
                }
                VigilAnimatedToggle(
                    isOn: alertSoundEnabled,
                    accessibilityTitle: "规则拦截与报错提示音"
                ) { enabled in
                    alertSoundEnabled = enabled
                }
            }
        }

        VigilSettingsDivider()

        VigilSettingsRow(title: "锁屏 / 息屏自动静音") {
            VigilAnimatedToggle(
                isOn: muteWhenAway,
                accessibilityTitle: "锁屏或息屏自动静音"
            ) { enabled in
                muteWhenAway = enabled
            }
        }

        VigilSettingsDivider()

        VigilSettingsRow(title: "本地提示音勿扰（23:00–08:00）") {
            VigilAnimatedToggle(
                isOn: quietHoursEnabled,
                accessibilityTitle: "本地提示音勿扰 23:00 到 08:00"
            ) { enabled in
                quietHoursEnabled = enabled
            }
        }
    }

    @ViewBuilder
    private var opticalEyesContent: some View {
        VigilSettingsStackedRow(title: "光学渲染引擎") {
            VigilSegmentedPicker(
                options: OpticalEyeRenderEngine.allCases,
                selection: store.opticalEyeRenderEngine,
                titleForOption: \.title
            ) { engine in
                store.setOpticalEyeRenderEngine(engine)
            }
            .accessibilityLabel("光学渲染引擎")
        } footer: {
            Text(store.opticalEyeRenderEngine.summary)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(3)
                .padding(.top, 2)
        }

        VigilSettingsDivider()

        VigilSettingsRow(
            title: "视线跟随",
            description: "仅展开或悬停时 60–120Hz 跟手，收起态零全局鼠标监听"
        ) {
            VigilAnimatedToggle(
                isOn: store.opticalEyesGazeEnabled,
                accessibilityTitle: "视线跟随"
            ) { enabled in
                store.setOpticalEyesGazeEnabled(enabled)
            }
        }

        VigilSettingsDivider()

        VigilSettingsStackedRow(title: "通用兜底原型") {
            VigilSegmentedPicker(
                options: OpticalEyeFallbackArchetype.allCases,
                selection: store.opticalEyeFallbackArchetype,
                titleForOption: \.title
            ) { archetype in
                store.setOpticalEyeFallbackArchetype(archetype)
            }
            .accessibilityLabel("通用兜底原型")
        } footer: {
            Text("用于未来 OTLP / 未知 Agent 接入：\(store.opticalEyeFallbackArchetype.summary)")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(3)
                .padding(.top, 2)
        }
    }

    private func triggerPreview() {
        store.triggerCompletionPeekPreview()
        previewResetTask?.cancel()
        showPreviewToast = true
        previewResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            guard !Task.isCancelled else { return }
            showPreviewToast = false
        }
    }
}

/// 隔离 `store.workspaces` 高频观测，避免运行中任务心跳触发整个 `IslandScreenSettingsTab` 重绘。
private struct ClearCompletedWorkspacesSettingsRow: View {
    let store: PulseStore

    var body: some View {
        VigilSettingsRow(title: "清理已完成任务 Tab") {
            VigilActionButton(
                title: store.hasClearableCompletedWorkspaces
                    ? "清理 \(store.clearableCompletedWorkspaceCount) 个已完成"
                    : "暂无可清理项",
                icon: "eraser",
                tone: .neutral
            ) {
                store.clearCompletedWorkspaces()
            }
            .disabled(!store.hasClearableCompletedWorkspaces)
            .opacity(store.hasClearableCompletedWorkspaces ? 1.0 : 0.45)
        }
        .monospacedDigit()
    }
}

private struct VigilSoundPreviewButton: View {
    let event: VigilSoundEvent
    let onPreview: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: onPreview) {
            Image(systemName: "speaker.wave.2")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(Color.white.opacity(isHovered ? 0.92 : 0.62))
                .frame(width: 26, height: 24)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.11 : 0.05))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .stroke(Color.white.opacity(isHovered ? 0.18 : 0.09), lineWidth: 1)
                        )
                )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .help("试听\(event.title)提示音")
        .accessibilityLabel("试听\(event.title)提示音")
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
    }
}

// MARK: - 后台服务与更新区块

struct DaemonLifecycleSettingsSection: View {
    let store: PulseStore
    var loginItemModel: LoginItemStatusModel? = nil

    @State private var automaticallyChecksForUpdates: Bool = true
    @State private var lastCheckDescription: String? = nil

    private var shortVersion: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        if let version, !version.isEmpty {
            return version
        }
        return "0.1.0"
    }

    var body: some View {
        VigilSettingsSection("启动、后台服务与更新") {
            if let loginItemModel {
                VigilSettingsRow(title: "开机启动 Vigil 桌面界面") {
                    VigilAnimatedToggle(
                        isOn: loginItemModel.isEnabled,
                        accessibilityTitle: "开机启动 Vigil 桌面界面"
                    ) { enabled in
                        loginItemModel.setEnabled(enabled)
                    }
                } footer: {
                    if loginItemModel.requiresApproval {
                        HStack(spacing: 10) {
                            Image(systemName: "exclamationmark.circle")
                                .font(VigilSettingsTypography.controlStrong)
                                .foregroundStyle(PulsePalette.amber)
                            Text("系统正在等待你在「系统设置 → 通用 → 登录项」中批准 Vigil 自启。")
                                .font(VigilSettingsTypography.body)
                                .foregroundStyle(PulsePalette.amber.opacity(0.92))
                                .lineSpacing(3)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 8)
                            VigilActionButton(title: "打开登录项设置", tone: .neutral) {
                                loginItemModel.openSystemLoginItemsSettings()
                            }
                        }
                        .padding(.top, 2)
                    } else if let errorMessage = loginItemModel.errorMessage {
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: "info.circle")
                                .font(VigilSettingsTypography.control)
                                .foregroundStyle(PulsePalette.warn)
                                .padding(.top, 2)
                            Text(errorMessage)
                                .font(VigilSettingsTypography.body)
                                .foregroundStyle(PulsePalette.warn.opacity(0.92))
                                .lineSpacing(3)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.top, 2)
                    }
                }
                .task {
                    await Task.yield()
                    loginItemModel.refresh()
                }

                VigilSettingsDivider()
            }

            VigilSettingsRow(
                title: "Vigil 后台服务",
                description: store.daemonProbe.launchAgentInstalled ? "后台服务已启用" : "后台服务未启用"
            ) {
                HStack(alignment: .center, spacing: 8) {
                    VigilStatusBadge(
                        title: store.isConnected ? "运行中" : "未连接",
                        tint: store.isConnected ? PulsePalette.emerald : PulsePalette.amber
                    )

                    VigilActionButton(
                        title: store.isConnected ? "重启后台服务" : "启动后台服务",
                        icon: store.isConnected ? "arrow.triangle.2.circlepath" : "play.fill",
                        tone: store.isConnected ? .neutral : .emerald
                    ) {
                        if store.isConnected {
                            store.restartLocalDaemon()
                        } else {
                            store.startLocalDaemon()
                        }
                    }
                    .disabled(store.isDaemonActionInFlight)
                    .opacity(store.isDaemonActionInFlight ? 0.55 : 1.0)

                    VigilActionButton(
                        title: "刷新状态",
                        icon: "arrow.clockwise",
                        tone: .neutral
                    ) {
                        store.refreshDaemonLifecycle()
                    }
                    .disabled(store.isDaemonActionInFlight)
                    .opacity(store.isDaemonActionInFlight ? 0.55 : 1.0)
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "开机保持后台运行，异常退出后自动重启",
                description: "开机自启，异常退出 3 秒后自动重启",
                tooltip: "写入 ~/Library/LaunchAgents，异常退出 3 秒后自动重启。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.daemonProbe.launchAgentInstalled,
                    accessibilityTitle: "开机保持后台运行，异常退出后自动重启",
                    isDisabled: !store.daemonProbe.canManageLocally || store.isDaemonActionInFlight
                ) { next in
                    store.setLaunchAgentEnabled(next)
                }
            }
            .monospacedDigit()

            if let notice = store.lastDaemonActionNotice?.trimmingCharacters(in: .whitespacesAndNewlines),
               !notice.isEmpty {
                VigilSettingsDivider()

                Text(notice)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(Color.white.opacity(0.68))
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            VigilSettingsDivider()

            VigilSettingsRow(title: "自动检查更新") {
                VigilAnimatedToggle(
                    isOn: automaticallyChecksForUpdates,
                    accessibilityTitle: "自动检查更新"
                ) { enabled in
                    automaticallyChecksForUpdates = enabled
                    VigilUpdater.shared.automaticallyChecksForUpdates = enabled
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "当前版本 v\(shortVersion)",
                description: lastCheckDescription ?? (
                    VigilUpdater.shared.isSparkleAvailable
                        ? nil
                        : "本地开发构建"
                )
            ) {
                VigilActionButton(
                    title: "检查更新…",
                    icon: "arrow.down.circle",
                    tone: .neutral
                ) {
                    VigilUpdater.shared.checkForUpdates()
                    lastCheckDescription = VigilUpdater.shared.lastCheckDescription
                }
            }
        }
        .task {
            await Task.yield()
            store.refreshDaemonLifecycle()
            automaticallyChecksForUpdates = VigilUpdater.shared.automaticallyChecksForUpdates
            lastCheckDescription = VigilUpdater.shared.lastCheckDescription
        }
    }
}

private struct RemoteNotifySettingsSection: View {
    private enum PendingTestTarget: Equatable {
        case all
        case channel(String)
    }

    let store: PulseStore
    var isFirstSection: Bool = false
    var embeddedInDisclosure: Bool = false

    @State private var draft: RemoteNotifyConfig
    @State private var revealDingtalkStreamSecret = false
    @State private var dingtalkTargetUserIdsText: String
    @State private var pendingTestAfterSave: PendingTestTarget?

    private static let awayThresholdOptions = [180, 300, 600, 900]
    private static let awayGraceOptions = [0, 15, 30, 60]
    private static let activeGraceOptions = [30, 60, 90, 180]
    private static let waveDurationOptions = [60, 120, 300]
    private static let dingtalkTokenTtlOptions = [60, 120, 180, 300]

    init(store: PulseStore, isFirstSection: Bool = false, embeddedInDisclosure: Bool = false) {
        self.store = store
        self.isFirstSection = isFirstSection
        self.embeddedInDisclosure = embeddedInDisclosure
        self._draft = State(initialValue: store.remoteNotifyConfig)
        let initialStream = store.remoteNotifyConfig.resolvedDingtalkStream
        self._dingtalkTargetUserIdsText = State(
            initialValue: initialStream.targetUserIds.joined(separator: ", ")
        )
    }

    private static func hasDingtalkStreamCredentials(_ stream: DingtalkStreamConfig) -> Bool {
        if stream.enabled { return true }
        let hasClientId = !(stream.clientId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasClientSecret = !(stream.clientSecret?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasTemplate = !(stream.cardTemplateId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        return hasClientId || hasClientSecret || hasTemplate || !stream.targetUserIds.isEmpty
    }

    private var presenceBadge: (title: String, tint: Color) {
        switch store.currentPresenceState {
        case "away":
            return ("已离桌", PulsePalette.sky)
        case "idle":
            return ("短暂空闲", PulsePalette.amber)
        default:
            return ("在桌活跃", PulsePalette.emerald)
        }
    }

    private var hasUnsavedChanges: Bool {
        draft != store.remoteNotifyConfig
    }

    private var hasNonTopLevelDraftChanges: Bool {
        let normalizedDraft = RemoteNotifyConfig(
            enabled: store.remoteNotifyConfig.enabled,
            macosLocalNotificationsEnabled: store.remoteNotifyConfig.macosLocalNotificationsEnabled,
            awayIdleThresholdSec: draft.awayIdleThresholdSec,
            approvalGraceAwaySec: draft.approvalGraceAwaySec,
            approvalGraceActiveSec: draft.approvalGraceActiveSec,
            minWaveDurationSec: draft.minWaveDurationSec,
            cooldownSec: draft.cooldownSec,
            events: draft.events,
            quietHours: draft.quietHours,
            dingtalkStream: draft.dingtalkStream
        )
        return normalizedDraft != store.remoteNotifyConfig
    }

    private func hasIncompleteDingtalkCredentials(_ stream: DingtalkStreamConfig) -> Bool {
        guard stream.enabled else { return false }
        let hasClientId = !(stream.clientId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasClientSecret = !(stream.clientSecret?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasTemplate = !(stream.cardTemplateId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        return !(hasClientId && hasClientSecret && hasTemplate)
    }

    private func resetDraftToSaved() {
        pendingTestAfterSave = nil
        draft = store.remoteNotifyConfig
        dingtalkTargetUserIdsText = store.remoteNotifyConfig.resolvedDingtalkStream.targetUserIds.joined(separator: ", ")
    }

    private func applyTopLevelToggle(enabled: Bool? = nil, macosLocalNotificationsEnabled: Bool? = nil) {
        updateConfig(
            enabled: enabled,
            macosLocalNotificationsEnabled: macosLocalNotificationsEnabled
        )
        let isDisablingMaster = (enabled == false)
        let safeCredentials = isDisablingMaster
            || macosLocalNotificationsEnabled != nil
            || !hasIncompleteDingtalkCredentials(draft.resolvedDingtalkStream)
        if store.isConnected && !store.notifyActionBusy && !hasNonTopLevelDraftChanges && safeCredentials {
            pendingTestAfterSave = nil
            store.saveRemoteNotifyConfig(draft)
        }
    }

    private var hasFeedbackOrTestResults: Bool {
        let hasFeedback = !(store.notifyFeedbackMessage?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        return hasFeedback || !store.lastNotifyTestResults.isEmpty
    }

    private var shouldShowNotifyWorkspace: Bool {
        draft.enabled
            || draft.macosLocalNotificationsEnabled
            || hasUnsavedChanges
            || hasFeedbackOrTestResults
            || resolvedDingtalkStream.enabled
    }

    private var notifyPolicySummary: String {
        let awayMin = normalizedOption(draft.awayIdleThresholdSec, in: Self.awayThresholdOptions, fallback: 300) / 60
        let awayGrace = normalizedOption(draft.approvalGraceAwaySec, in: Self.awayGraceOptions, fallback: 15)
        let graceLabel = awayGrace == 0 ? "立即" : "\(awayGrace)s"
        let eventCount = [
            draft.events.approvalPending,
            draft.events.stalledOrRedAlert,
            draft.events.longWaveSettled,
        ].filter { $0 }.count
        var parts = ["空闲 \(awayMin)m", "宽限 \(graceLabel)", "\(eventCount) 类事件"]
        if draft.quietHours.enabled {
            parts.append("勿扰已开")
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if embeddedInDisclosure {
                coreNotifyRows
            } else {
                VigilSettingsSection("离开电脑时远程通知", isFirst: isFirstSection) {
                    coreNotifyRows
                }
            }

            if shouldShowNotifyWorkspace {
                if embeddedInDisclosure {
                    VigilSettingsDivider()
                    VigilDisclosureRow(
                        title: "推送判定阈值、宽限期与勿扰策略",
                        summary: notifyPolicySummary,
                        defaultExpanded: false
                    ) {
                        policyThresholdRows
                    }
                    VigilSettingsDivider()
                } else {
                    VigilCollapsibleSection(
                        "推送判定阈值、宽限期与勿扰策略",
                        summary: notifyPolicySummary,
                        topPadding: 10
                    ) {
                        policyThresholdRows
                    }
                }

                dingtalkStreamApprovalSection
            }
        }
        .onAppear {
            draft = store.remoteNotifyConfig
            let loadedStream = store.remoteNotifyConfig.resolvedDingtalkStream
            dingtalkTargetUserIdsText = loadedStream.targetUserIds.joined(separator: ", ")
            if store.isConnected {
                store.refreshRemoteNotifyConfig()
            }
        }
        .onDisappear {
            pendingTestAfterSave = nil
        }
        .onChange(of: store.remoteNotifyConfig) { _, next in
            draft = next
            let nextStream = next.resolvedDingtalkStream
            let incomingIds = nextStream.targetUserIds
            if Self.parseCommaSeparatedIds(dingtalkTargetUserIdsText) != incomingIds {
                dingtalkTargetUserIdsText = incomingIds.joined(separator: ", ")
            }
        }
        .onChange(of: store.notifyActionBusy) { wasBusy, isBusy in
            guard wasBusy && !isBusy, let pending = pendingTestAfterSave else { return }
            pendingTestAfterSave = nil
            guard !store.notifyFeedbackIsError else { return }
            switch pending {
            case .all:
                store.sendTestNotification()
            case let .channel(channelId):
                store.sendTestNotification(channelId: channelId)
            }
        }
    }

    @ViewBuilder
    private var coreNotifyRows: some View {
                VigilSettingsRow(
                    title: "开启离开后远程通知",
                    description: "离开或锁屏时，通过钉钉互动审批卡片或系统通知提醒并支持远程处理"
                ) {
                    HStack(spacing: 10) {
                        VigilStatusBadge(title: presenceBadge.title, tint: presenceBadge.tint)
                        VigilAnimatedToggle(
                            isOn: draft.enabled,
                            accessibilityTitle: "开启离开后远程通知"
                        ) { next in
                            applyTopLevelToggle(enabled: next)
                        }
                    }
                }

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "macOS 离桌系统通知",
                    description: "仅在离桌或锁屏时发送系统通知，点击直达对应窗口"
                ) {
                    VigilAnimatedToggle(
                        isOn: draft.macosLocalNotificationsEnabled,
                        accessibilityTitle: "macOS 本地系统通知"
                    ) { next in
                        applyTopLevelToggle(macosLocalNotificationsEnabled: next)
                    }
                }

                if shouldShowNotifyWorkspace {
                    VigilSettingsDivider()

                    if hasUnsavedChanges {
                        unsavedDraftReminderBanner()
                        VigilSettingsDivider()
                    }

                    VigilSettingsRow(
                        title: hasUnsavedChanges ? "保存配置并测试连通性" : "配置与连通性测试"
                    ) {
                        HStack(spacing: 8) {
                            VigilActionButton(
                                title: store.notifyActionBusy ? "处理中…" : "发送测试通知",
                                icon: "paperplane",
                                tone: .neutral
                            ) {
                                triggerTestNotification(channelId: nil)
                            }
                            .disabled(store.notifyActionBusy)
                            .opacity(store.notifyActionBusy ? 0.55 : 1.0)
                            .help(hasUnsavedChanges ? "将先保存当前修改，再发送测试通知" : "发送测试通知验证各启用通道")

                            VigilActionButton(
                                title: store.notifyActionBusy ? "保存中…" : "保存配置",
                                icon: "checkmark.circle",
                                tone: hasUnsavedChanges ? .emerald : .accent
                            ) {
                                pendingTestAfterSave = nil
                                store.saveRemoteNotifyConfig(draft)
                            }
                            .disabled(store.notifyActionBusy)
                            .opacity(store.notifyActionBusy ? 0.55 : 1.0)
                        }
                    } footer: {
                        VStack(alignment: .leading, spacing: 6) {
                            if let feedback = store.notifyFeedbackMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
                               !feedback.isEmpty {
                                HStack(alignment: .top, spacing: 6) {
                                    Image(systemName: store.notifyFeedbackIsError ? "exclamationmark.triangle" : "checkmark.circle")
                                        .font(VigilSettingsTypography.captionStrong)
                                        .padding(.top, 1)
                                    Text(feedback)
                                        .font(VigilSettingsTypography.captionMedium)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .foregroundStyle(store.notifyFeedbackIsError ? PulsePalette.coral : PulsePalette.emerald)
                            }

                            if !store.lastNotifyTestResults.isEmpty {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(Array(store.lastNotifyTestResults.enumerated()), id: \.offset) { _, result in
                                        VStack(alignment: .leading, spacing: 4) {
                                            HStack(spacing: 8) {
                                                Image(systemName: result.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                                                    .font(VigilSettingsTypography.captionStrong)
                                                    .foregroundStyle(result.ok ? PulsePalette.emerald : PulsePalette.coral)

                                                Text(result.channelName.isEmpty ? result.channelId : result.channelName)
                                                    .font(VigilSettingsTypography.captionMedium)
                                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                                    .lineLimit(1)

                                                VigilSoftTag(title: Self.channelKindLabel(result.kind))

                                                Spacer(minLength: 4)

                                                if let statusCode = result.statusCode {
                                                    Text("HTTP \(statusCode)")
                                                        .font(VigilSettingsTypography.code)
                                                        .monospacedDigit()
                                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                                }

                                                Text("\(result.latencyMs)ms")
                                                    .font(VigilSettingsTypography.code)
                                                    .monospacedDigit()
                                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                            }

                                            if let err = result.error, !err.isEmpty {
                                                Text(err)
                                                    .font(VigilSettingsTypography.caption)
                                                    .foregroundStyle(PulsePalette.coral)
                                                    .lineLimit(4)
                                                    .fixedSize(horizontal: false, vertical: true)
                                                    .textSelection(.enabled)
                                                    .frame(maxWidth: .infinity, alignment: .leading)
                                                    .help(err)
                                            }
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(
                                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                .fill(VigilSettingsTheme.insetSurface)
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
    }

    @ViewBuilder
    private var policyThresholdRows: some View {
                    VigilSettingsRow(
                        title: "无操作多久视为离开",
                        tooltip: "连续无键鼠输入达到该时长后自动切换为已离桌，缩短远程提醒等待时间。"
                    ) {
                        VigilSegmentedPicker(
                            options: Self.awayThresholdOptions,
                            selection: normalizedOption(draft.awayIdleThresholdSec, in: Self.awayThresholdOptions, fallback: 300),
                            titleForOption: { "\($0 / 60) 分钟" },
                            expands: false
                        ) { sec in
                            updateConfig(awayIdleThresholdSec: sec)
                        }
                    }

                    VigilSettingsDivider()

                    VigilSettingsStackedRow(title: "等待与耗时通知门槛") {
                        EmptyView()
                    } control: {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 12) {
                                Text("离开后等待多久推送")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .frame(width: 132, alignment: .leading)

                                VigilSegmentedPicker(
                                    options: Self.awayGraceOptions,
                                    selection: normalizedOption(draft.approvalGraceAwaySec, in: Self.awayGraceOptions, fallback: 15),
                                    titleForOption: { $0 == 0 ? "立即" : "\($0) 秒" },
                                    expands: false
                                ) { sec in
                                    updateConfig(approvalGraceAwaySec: sec)
                                }
                            }

                            HStack(spacing: 12) {
                                Text("使用中等待多久推送")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .frame(width: 132, alignment: .leading)

                                VigilSegmentedPicker(
                                    options: Self.activeGraceOptions,
                                    selection: normalizedOption(draft.approvalGraceActiveSec, in: Self.activeGraceOptions, fallback: 90),
                                    titleForOption: { "\($0) 秒" },
                                    expands: false
                                ) { sec in
                                    updateConfig(approvalGraceActiveSec: sec)
                                }
                            }

                            HStack(spacing: 12) {
                                Text("单次任务超过此时长再通知")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .frame(width: 132, alignment: .leading)

                                VigilSegmentedPicker(
                                    options: Self.waveDurationOptions,
                                    selection: normalizedOption(draft.minWaveDurationSec, in: Self.waveDurationOptions, fallback: 120),
                                    titleForOption: { "\($0 / 60) 分钟" },
                                    expands: false
                                ) { sec in
                                    updateConfig(minWaveDurationSec: sec)
                                }
                            }
                        }
                    }

                    VigilSettingsDivider()

                    VigilSettingsRow(title: "远程推送勿扰时段") {
                        VigilAnimatedToggle(
                            isOn: draft.quietHours.enabled,
                            accessibilityTitle: "远程推送勿扰时段"
                        ) { next in
                            updateConfig(
                                quietHours: RemoteNotifyQuietHours(
                                    enabled: next,
                                    startHour: draft.quietHours.startHour,
                                    endHour: draft.quietHours.endHour
                                )
                            )
                        }
                    }

                    VigilCollapsibleSubRow(isVisible: draft.quietHours.enabled) {
                        VigilSettingsRow(title: "勿扰起止时间") {
                            HStack(spacing: 8) {
                                hourPicker(
                                    label: "开始",
                                    hour: draft.quietHours.startHour
                                ) { nextStart in
                                    updateConfig(
                                        quietHours: RemoteNotifyQuietHours(
                                            enabled: draft.quietHours.enabled,
                                            startHour: nextStart,
                                            endHour: draft.quietHours.endHour
                                        )
                                    )
                                }

                                Text("至")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.metaText)

                                hourPicker(
                                    label: "结束",
                                    hour: draft.quietHours.endHour
                                ) { nextEnd in
                                    updateConfig(
                                        quietHours: RemoteNotifyQuietHours(
                                            enabled: draft.quietHours.enabled,
                                            startHour: draft.quietHours.startHour,
                                            endHour: nextEnd
                                        )
                                    )
                                }
                            }
                        }
                    }

                    VigilSettingsDivider()

                    VigilSettingsStackedRow(title: "触发事件矩阵") {
                        EmptyView()
                    } control: {
                        HStack(spacing: 8) {
                            eventMatrixPill(
                                title: "审批挂起超时",
                                icon: "hand.raised",
                                isOn: draft.events.approvalPending
                            ) { next in
                                updateConfig(
                                    events: RemoteNotifyEvents(
                                        approvalPending: next,
                                        stalledOrRedAlert: draft.events.stalledOrRedAlert,
                                        longWaveSettled: draft.events.longWaveSettled
                                    )
                                )
                            }

                            eventMatrixPill(
                                title: "红灯卡死 / 冲突",
                                icon: "exclamationmark.triangle",
                                isOn: draft.events.stalledOrRedAlert
                            ) { next in
                                updateConfig(
                                    events: RemoteNotifyEvents(
                                        approvalPending: draft.events.approvalPending,
                                        stalledOrRedAlert: next,
                                        longWaveSettled: draft.events.longWaveSettled
                                    )
                                )
                            }

                            eventMatrixPill(
                                title: "长任务结束或失败",
                                icon: "flag.checkered",
                                isOn: draft.events.longWaveSettled
                            ) { next in
                                updateConfig(
                                    events: RemoteNotifyEvents(
                                        approvalPending: draft.events.approvalPending,
                                        stalledOrRedAlert: draft.events.stalledOrRedAlert,
                                        longWaveSettled: next
                                    )
                                )
                            }
                        }
                    }
    }

    private func unsavedDraftReminderBanner() -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.circle.fill")
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(PulsePalette.amber)

            Text("有未保存的更改")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(PulsePalette.amber.opacity(0.96))
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 8)

            VigilActionButton(
                title: "还原",
                tone: .neutral,
                compact: true
            ) {
                resetDraftToSaved()
            }
            .disabled(store.notifyActionBusy)
            .opacity(store.notifyActionBusy ? 0.55 : 1.0)

            VigilActionButton(
                title: store.notifyActionBusy ? "保存中…" : "立即保存",
                icon: "checkmark.circle",
                tone: .emerald,
                compact: true
            ) {
                pendingTestAfterSave = nil
                store.saveRemoteNotifyConfig(draft)
            }
            .disabled(store.notifyActionBusy)
            .opacity(store.notifyActionBusy ? 0.55 : 1.0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.10))
        )
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    private func triggerTestNotification(channelId: String?) {
        if hasUnsavedChanges {
            pendingTestAfterSave = channelId.map(PendingTestTarget.channel) ?? .all
            store.saveRemoteNotifyConfig(draft)
        } else {
            pendingTestAfterSave = nil
            store.sendTestNotification(channelId: channelId)
        }
    }

    private var resolvedDingtalkStream: DingtalkStreamConfig {
        draft.resolvedDingtalkStream
    }

    @ViewBuilder
    private var dingtalkStreamApprovalSection: some View {
        let stream = resolvedDingtalkStream

        let clientIdBinding = Binding<String>(
            get: { resolvedDingtalkStream.clientId ?? "" },
            set: { next in
                let trimmed = next.trimmingCharacters(in: .whitespacesAndNewlines)
                updateDingtalkStream { $0.clientId = trimmed.isEmpty ? nil : trimmed }
            }
        )
        let clientSecretBinding = Binding<String>(
            get: { resolvedDingtalkStream.clientSecret ?? "" },
            set: { next in
                let trimmed = next.trimmingCharacters(in: .whitespacesAndNewlines)
                updateDingtalkStream { $0.clientSecret = trimmed.isEmpty ? nil : trimmed }
            }
        )
        let cardTemplateIdBinding = Binding<String>(
            get: { resolvedDingtalkStream.cardTemplateId ?? "" },
            set: { next in
                let trimmed = next.trimmingCharacters(in: .whitespacesAndNewlines)
                updateDingtalkStream { $0.cardTemplateId = trimmed.isEmpty ? nil : trimmed }
            }
        )
        let targetUserIdsBinding = Binding<String>(
            get: { dingtalkTargetUserIdsText },
            set: { next in
                dingtalkTargetUserIdsText = next
                let parsed = Self.parseCommaSeparatedIds(next)
                updateDingtalkStream { $0.targetUserIds = parsed }
            }
        )

        let hasCredentialsConfigured = Self.hasDingtalkStreamCredentials(stream)
        let streamSummary: String = {
            if stream.enabled {
                return stream.targetUserIds.isEmpty ? "已启用" : "已启用 · 已绑 \(stream.targetUserIds.count) 人"
            }
            if hasCredentialsConfigured {
                return "已填凭证 · 未启用"
            }
            return "未配置"
        }()
        let streamBadge: String? = stream.enabled ? "已启用" : (hasCredentialsConfigured ? "已填凭证" : nil)
        let streamBadgeTint: Color = stream.enabled ? PulsePalette.emerald : PulsePalette.sky

        if embeddedInDisclosure {
            VigilDisclosureRow(
                title: "钉钉互动审批卡片",
                summary: streamSummary,
                summaryTint: stream.enabled ? PulsePalette.emerald : VigilSettingsTheme.rowDescription,
                defaultExpanded: stream.enabled
            ) {
                DingtalkStreamCredentialFieldsView(
                    streamEnabled: stream.enabled,
                    targetUserCount: stream.targetUserIds.count,
                    allowHighRiskRemoteAllow: stream.allowHighRiskRemoteAllow,
                    tokenTtlSec: normalizedOption(stream.tokenTtlSec, in: Self.dingtalkTokenTtlOptions, fallback: 120),
                    tokenTtlOptions: Self.dingtalkTokenTtlOptions,
                    notifyActionBusy: store.notifyActionBusy,
                    revealSecret: $revealDingtalkStreamSecret,
                    clientId: clientIdBinding,
                    clientSecret: clientSecretBinding,
                    cardTemplateId: cardTemplateIdBinding,
                    targetUserIdsText: targetUserIdsBinding,
                    onToggleEnabled: { next in
                        updateDingtalkStream { $0.enabled = next }
                    },
                    onToggleAllowHighRisk: { allowHighRisk in
                        updateDingtalkStream { $0.allowHighRiskRemoteAllow = allowHighRisk }
                    },
                    onSelectTokenTtl: { ttl in
                        updateDingtalkStream { $0.tokenTtlSec = ttl }
                    },
                    onSendTestCard: {
                        triggerTestNotification(channelId: "dingtalk_stream")
                    }
                )
            }
        } else {
            VigilCollapsibleSection(
                "钉钉互动审批卡片",
                summary: stream.targetUserIds.isEmpty ? nil : "已绑 \(stream.targetUserIds.count) 人",
                badge: streamBadge,
                badgeTint: streamBadgeTint,
                topPadding: 10,
                defaultExpanded: stream.enabled
            ) {
                DingtalkStreamCredentialFieldsView(
                    streamEnabled: stream.enabled,
                    targetUserCount: stream.targetUserIds.count,
                    allowHighRiskRemoteAllow: stream.allowHighRiskRemoteAllow,
                    tokenTtlSec: normalizedOption(stream.tokenTtlSec, in: Self.dingtalkTokenTtlOptions, fallback: 120),
                    tokenTtlOptions: Self.dingtalkTokenTtlOptions,
                    notifyActionBusy: store.notifyActionBusy,
                    revealSecret: $revealDingtalkStreamSecret,
                    clientId: clientIdBinding,
                    clientSecret: clientSecretBinding,
                    cardTemplateId: cardTemplateIdBinding,
                    targetUserIdsText: targetUserIdsBinding,
                    onToggleEnabled: { next in
                        updateDingtalkStream { $0.enabled = next }
                    },
                    onToggleAllowHighRisk: { allowHighRisk in
                        updateDingtalkStream { $0.allowHighRiskRemoteAllow = allowHighRisk }
                    },
                    onSelectTokenTtl: { ttl in
                        updateDingtalkStream { $0.tokenTtlSec = ttl }
                    },
                    onSendTestCard: {
                        triggerTestNotification(channelId: "dingtalk_stream")
                    }
                )
            }
        }
    }

    private func hourPicker(label: String, hour: Int, onChange: @escaping (Int) -> Void) -> some View {
        Menu {
            ForEach(0..<24, id: \.self) { h in
                Button(String(format: "%02d:00", h)) {
                    onChange(h)
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text("\(label) \(String(format: "%02d:00", ((hour % 24) + 24) % 24))")
                    .font(VigilSettingsTypography.codeMedium)
                    .monospacedDigit()
                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.caption)
            }
            .foregroundStyle(VigilSettingsTheme.rowTitle)
            .vigilInputSurface()
        }
        .menuStyle(.borderlessButton)
        .fixedSize(horizontal: true, vertical: false)
    }

    private func eventMatrixPill(
        title: String,
        icon: String,
        isOn: Bool,
        onToggle: @escaping (Bool) -> Void
    ) -> some View {
        Button {
            onToggle(!isOn)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: isOn ? "checkmark.square.fill" : "square")
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(isOn ? PulsePalette.emerald : VigilSettingsTheme.metaText)

                Image(systemName: icon)
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(isOn ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.metaText)

                Text(title)
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isOn ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowDescription)
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(isOn ? PulsePalette.emerald.opacity(0.10) : VigilSettingsTheme.insetSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(
                                isOn ? PulsePalette.emerald.opacity(0.28) : Color.clear,
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func updateConfig(
        enabled: Bool? = nil,
        macosLocalNotificationsEnabled: Bool? = nil,
        awayIdleThresholdSec: Int? = nil,
        approvalGraceAwaySec: Int? = nil,
        approvalGraceActiveSec: Int? = nil,
        minWaveDurationSec: Int? = nil,
        events: RemoteNotifyEvents? = nil,
        quietHours: RemoteNotifyQuietHours? = nil,
        dingtalkStream: DingtalkStreamConfig? = nil
    ) {
        draft = RemoteNotifyConfig(
            enabled: enabled ?? draft.enabled,
            macosLocalNotificationsEnabled: macosLocalNotificationsEnabled ?? draft.macosLocalNotificationsEnabled,
            awayIdleThresholdSec: awayIdleThresholdSec ?? draft.awayIdleThresholdSec,
            approvalGraceAwaySec: approvalGraceAwaySec ?? draft.approvalGraceAwaySec,
            approvalGraceActiveSec: approvalGraceActiveSec ?? draft.approvalGraceActiveSec,
            minWaveDurationSec: minWaveDurationSec ?? draft.minWaveDurationSec,
            cooldownSec: draft.cooldownSec,
            events: events ?? draft.events,
            quietHours: quietHours ?? draft.quietHours,
            dingtalkStream: dingtalkStream ?? draft.dingtalkStream
        )
    }

    private func updateDingtalkStream(_ mutate: (inout DingtalkStreamConfig) -> Void) {
        var next = draft.resolvedDingtalkStream
        mutate(&next)
        updateConfig(dingtalkStream: next)
    }

    private static func parseCommaSeparatedIds(_ raw: String) -> [String] {
        raw.split { $0 == "," || $0 == "，" }
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private func normalizedOption(_ current: Int, in options: [Int], fallback: Int) -> Int {
        if options.contains(current) { return current }
        return options.min(by: { abs($0 - current) < abs($1 - current) }) ?? fallback
    }

    private static func channelKindLabel(_ kind: String) -> String {
        switch kind {
        case "macos_local": return "macOS 本地"
        case "dingtalk_stream": return "钉钉互动卡片"
        default: return kind
        }
    }
}

/// 隔离钉钉互动卡片凭证表单叶视图：
/// 1. 避免单个输入框失焦/键入触发外层 `RemoteNotifySettingsSection` 整块重绘；
/// 2. 所有技术令牌字段关闭自动纠错与系统 AutoFill 启发式扫描；
/// 3. `Client Secret` 浏览/滚动态使用零 AppKit 安全层开销的纯 SwiftUI 脱敏态占位，点击编辑时再按需挂载 `SecureField`。
private struct DingtalkStreamCredentialFieldsView: View {
    let streamEnabled: Bool
    let targetUserCount: Int
    let allowHighRiskRemoteAllow: Bool
    let tokenTtlSec: Int
    let tokenTtlOptions: [Int]
    let notifyActionBusy: Bool
    @Binding var revealSecret: Bool
    @Binding var clientId: String
    @Binding var clientSecret: String
    @Binding var cardTemplateId: String
    @Binding var targetUserIdsText: String
    let onToggleEnabled: (Bool) -> Void
    let onToggleAllowHighRisk: (Bool) -> Void
    let onSelectTokenTtl: (Int) -> Void
    let onSendTestCard: () -> Void

    @State private var isEditingSecret = false
    @FocusState private var isSecretFocused: Bool

    private static let secretPlaceholder = "支持 ${ENV_VAR}，已保存密钥以脱敏形式展示"

    private var maskedSecretPreview: String {
        let count = clientSecret.count
        if count == 0 { return "" }
        return String(repeating: "•", count: min(max(count, 6), 12))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("启用钉钉互动审批卡片")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    Text("零公网端口，支持在手机钉钉执行单次「允许本次 / 拒绝 / 紧急刹车」。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    if targetUserCount > 0 {
                        VigilSoftTag(title: "已绑 \(targetUserCount) 人", tint: PulsePalette.emerald)
                            .monospacedDigit()
                    }
                    VigilAnimatedToggle(
                        isOn: streamEnabled,
                        accessibilityTitle: "启用钉钉互动审批卡片"
                    ) { next in
                        onToggleEnabled(next)
                    }
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                fieldRow(label: "Client ID (AppKey)", labelWidth: 116) {
                    TextField("dingxxxxxxxxxxxx 或 ${DINGTALK_CLIENT_ID}", text: $clientId)
                        .textFieldStyle(.plain)
                        .textContentType(nil)
                        .autocorrectionDisabled(true)
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .vigilInputSurface()
                }

                fieldRow(label: "Client Secret", labelWidth: 116) {
                    HStack(spacing: 6) {
                        Group {
                            if revealSecret {
                                TextField(Self.secretPlaceholder, text: $clientSecret)
                                    .textFieldStyle(.plain)
                                    .textContentType(nil)
                                    .autocorrectionDisabled(true)
                                    .focused($isSecretFocused)
                            } else if isEditingSecret {
                                SecureField(Self.secretPlaceholder, text: $clientSecret)
                                    .textFieldStyle(.plain)
                                    .textContentType(nil)
                                    .autocorrectionDisabled(true)
                                    .focused($isSecretFocused)
                            } else {
                                HStack(spacing: 0) {
                                    if maskedSecretPreview.isEmpty {
                                        Text(Self.secretPlaceholder)
                                            .foregroundStyle(VigilSettingsTheme.metaText)
                                            .lineLimit(1)
                                            .truncationMode(.tail)
                                    } else {
                                        Text(maskedSecretPreview)
                                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .frame(maxWidth: .infinity, minHeight: 15, alignment: .leading)
                                .contentShape(Rectangle())
                                .onTapGesture {
                                    isEditingSecret = true
                                    DispatchQueue.main.async {
                                        isSecretFocused = true
                                    }
                                }
                            }
                        }
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .vigilInputSurface(isFocused: isSecretFocused)

                        Button {
                            revealSecret.toggle()
                            if revealSecret {
                                isEditingSecret = false
                            }
                        } label: {
                            Image(systemName: revealSecret ? "eye.slash" : "eye")
                                .font(VigilSettingsTypography.control)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .frame(width: 14, height: 15)
                                .vigilInputSurface()
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                    .onChange(of: isSecretFocused) { _, focused in
                        if !focused && isEditingSecret {
                            isEditingSecret = false
                        }
                    }
                }

                fieldRow(label: "卡片模板 ID", labelWidth: 116) {
                    TextField("xxxxxxxx.schema", text: $cardTemplateId)
                        .textFieldStyle(.plain)
                        .textContentType(nil)
                        .autocorrectionDisabled(true)
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .vigilInputSurface()
                }

                VStack(alignment: .leading, spacing: 4) {
                    fieldRow(label: "接收用户 Staff ID", labelWidth: 116) {
                        TextField("例如：manager01, user02（逗号分隔）", text: $targetUserIdsText)
                            .textFieldStyle(.plain)
                            .textContentType(nil)
                            .autocorrectionDisabled(true)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .vigilInputSurface()
                    }

                    Text("开启并保存后，直接在手机钉钉给 Vigil 机器人发一句「绑定」即可自动填入，无需手抄。")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.leading, 126)
                }

                Divider()
                    .overlay(VigilSettingsTheme.rowDivider)

                HStack(alignment: .center, spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("高危不可逆操作仅允许远程拒绝（推荐）")
                            .font(VigilSettingsTypography.controlStrong)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                        Text("开启时，删除、强推等高危动作在手机钉钉仅显示「拒绝 / 紧急刹车」，禁止远程放行。")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    Spacer(minLength: 8)

                    VigilAnimatedToggle(
                        isOn: !allowHighRiskRemoteAllow,
                        accessibilityTitle: "高危不可逆操作仅允许远程拒绝（推荐）"
                    ) { rejectOnly in
                        onToggleAllowHighRisk(!rejectOnly)
                    }
                }

                if allowHighRiskRemoteAllow {
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(PulsePalette.amber)
                            .padding(.top, 1)
                        Text("风控提示：当前已允许在手机钉钉远程放行高危不可逆操作（仍严禁触发「始终允许」）。请确认仅向受信任的 Staff ID 推送卡片。")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(PulsePalette.amber.opacity(0.95))
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(PulsePalette.amber.opacity(0.10))
                    )
                }

                HStack(alignment: .center, spacing: 10) {
                    Text("卡片审批有效期")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: 116, alignment: .leading)

                    VigilSegmentedPicker(
                        options: tokenTtlOptions,
                        selection: tokenTtlSec,
                        titleForOption: { "\($0)s" },
                        expands: false
                    ) { ttl in
                        onSelectTokenTtl(ttl)
                    }

                    Spacer(minLength: 8)

                    VigilActionButton(
                        title: "发送互动测试卡片",
                        icon: "paperplane",
                        tone: .neutral,
                        compact: true
                    ) {
                        onSendTestCard()
                    }
                    .disabled(notifyActionBusy)
                    .opacity(notifyActionBusy ? 0.55 : 1.0)
                }
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
            )
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func fieldRow<Field: View>(
        label: String,
        labelWidth: CGFloat = 96,
        @ViewBuilder field: () -> Field
    ) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Text(label)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineLimit(1)
                .frame(width: labelWidth, alignment: .leading)
            field()
        }
    }
}



// MARK: - Tab 3: Agent 接入

enum DataSourcesSessionGrouping {
    struct GroupedBrandUsage: Equatable, Sendable {
        var sessionCount: Int = 0
        var totalTurns: Int = 0
        var totalActions: Int = 0
        var totalTokens: Int = 0
        var outputTokens: Int = 0
        var lastActivityAt: Double?
        var latestModel: String?
        private var latestModelActivityAt: Double = -.infinity

        mutating func merge(_ session: LiveSessionSnapshot) {
            sessionCount += 1
            totalTurns += session.projection.summary.totalTurns
            totalActions += session.projection.summary.totalActions
            for turn in session.projection.turns {
                if let tokens = turn.stopAttribution?.totalTokens {
                    totalTokens += tokens
                }
                if let outTokens = turn.stopAttribution?.outputTokens {
                    outputTokens += outTokens
                }
            }
            if session.lastActivityAt > 0 {
                if let currentMax = lastActivityAt {
                    if session.lastActivityAt > currentMax {
                        lastActivityAt = session.lastActivityAt
                    }
                } else {
                    lastActivityAt = session.lastActivityAt
                }
            }
            if let rawModel = session.projection.turns.last?.stopAttribution?.model?
                .trimmingCharacters(in: .whitespacesAndNewlines),
               !rawModel.isEmpty,
               session.lastActivityAt > latestModelActivityAt {
                latestModelActivityAt = session.lastActivityAt
                latestModel = rawModel
            }
        }
    }

    static func normalizedBrandKey(for agentType: String) -> String {
        let trimmed = agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !trimmed.isEmpty && !AgentLogoView.isRecognizedBrand(agentType: trimmed) {
            return trimmed
        }
        switch AgentBrand(agentType: agentType) {
        case .pi: return "pi"
        case .gemini: return "gemini"
        case .claude: return "claude"
        case .codex: return "codex"
        case .workbuddy: return "workbuddy"
        case .dsh: return "dsh"
        case .copilot: return "copilot"
        }
    }

    static func groupedUsage(from sessions: [LiveSessionSnapshot]) -> [String: GroupedBrandUsage] {
        var grouped: [String: GroupedBrandUsage] = [:]
        for session in sessions {
            let key = normalizedBrandKey(for: session.agentType)
            grouped[key, default: GroupedBrandUsage()].merge(session)
        }
        return grouped
    }

    static func groupedSessionCounts(from sessions: [LiveSessionSnapshot]) -> [String: Int] {
        var counts: [String: Int] = [:]
        for session in sessions {
            let key = normalizedBrandKey(for: session.agentType)
            counts[key, default: 0] += 1
        }
        return counts
    }
}

enum AgentFleetWorkbenchPolicy {
    /// 单行工具高度（4pt 网格：44pt），兼顾扫读密度与点击热区。
    static let rosterRowHeight: CGFloat = 44
    /// 列表可视行上限；超过该数量时左侧清单启用内滚动并保持整块高度恒定，避免长列表撑爆页面。
    static let maxUnscrolledRowCount: Int = 8
    /// 超过该工具数量时在清单顶部自动显露即时搜索框，面向未来多协议/多宿主扩展。
    static let searchBarThreshold: Int = 8
    /// 左侧清单内滚动最大高度（8 × 44pt = 352pt）。
    static let rosterMaxScrollHeight: CGFloat = CGFloat(maxUnscrolledRowCount) * rosterRowHeight

    static func shouldShowSearchBar(totalSourceCount: Int) -> Bool {
        totalSourceCount >= searchBarThreshold
    }

    static func shouldUseScrollableRoster(visibleRowCount: Int) -> Bool {
        visibleRowCount > maxUnscrolledRowCount
    }

    static func splitUndetectedSources(
        _ sources: [AgentSourceStatus],
        focusedSourceId: String?,
        isSearching: Bool
    ) -> (primary: [AgentSourceStatus], undetected: [AgentSourceStatus], shouldSplit: Bool) {
        if isSearching {
            return (sources, [], false)
        }
        let installedOrFocused = sources.filter {
            $0.detectedOnDisk || $0.activeSessionCount > 0 || focusedSourceId == $0.id
        }
        let undetected = sources.filter {
            !$0.detectedOnDisk && $0.activeSessionCount == 0 && focusedSourceId != $0.id
        }
        let shouldSplit = !installedOrFocused.isEmpty && undetected.count >= 2
        return (shouldSplit ? installedOrFocused : sources, shouldSplit ? undetected : [], shouldSplit)
    }

    static func resolveSelectedSourceId(
        in sources: [AgentSourceStatus],
        focusedSourceId: String?,
        currentSelectionId: String?,
        tokenCountBySourceId: [String: Int]
    ) -> String? {
        guard !sources.isEmpty else { return nil }
        if let focused = focusedSourceId, sources.contains(where: { $0.id == focused }) {
            return focused
        }
        if let current = currentSelectionId, sources.contains(where: { $0.id == current }) {
            return current
        }
        if let active = sources.first(where: { $0.activeSessionCount > 0 }) {
            return active.id
        }
        if let busiest = sources
            .filter({ (tokenCountBySourceId[$0.id] ?? 0) > 0 })
            .max(by: { lhs, rhs in
                (tokenCountBySourceId[lhs.id] ?? 0) < (tokenCountBySourceId[rhs.id] ?? 0)
            }) {
            return busiest.id
        }
        if let detected = sources.first(where: { $0.detectedOnDisk }) {
            return detected.id
        }
        return sources.first?.id
    }
}

@MainActor
private enum AgentInstructionFileSpecCache {
    private struct Entry {
        let harnessPackPath: String?
        let spec: AgentInstructionFileSpec?
        let cachedAt: CFAbsoluteTime
    }

    private static var cache: [String: Entry] = [:]
    private static let ttlSeconds: CFAbsoluteTime = 15.0

    static func resolve(sourceId: String, harnessPackPath: String?) -> AgentInstructionFileSpec? {
        let now = CFAbsoluteTimeGetCurrent()
        if let entry = cache[sourceId],
           entry.harnessPackPath == harnessPackPath,
           now - entry.cachedAt < ttlSeconds {
            return entry.spec
        }
        let resolved = AgentInstructionFileResolver.resolve(
            sourceId: sourceId,
            harnessPackPath: harnessPackPath
        )
        cache[sourceId] = Entry(
            harnessPackPath: harnessPackPath,
            spec: resolved,
            cachedAt: now
        )
        return resolved
    }

    static func invalidate(sourceId: String) {
        cache.removeValue(forKey: sourceId)
    }
}

private struct DataSourcesSettingsTab: View {
    let store: PulseStore
    let loginItemModel: LoginItemStatusModel
    let navigation: SettingsNavigationModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var isContextPolicyHighlighted = false
    @State private var isLocalHooksExpanded = false
    @State private var isAutoRetryExpanded = false
    @State private var isOtlpReceiverExpanded = false
    @State private var hasInitializedHooksExpansion = false

    private var autoRetrySummary: String {
        if store.autoRetryEnabled {
            return "已开启 · 最多 \(store.autoRetryLimitPreset.title)"
        }
        return "已关闭"
    }

    var body: some View {
        SettingsPageHeader(
            title: "AI 工具与运行策略",
            subtitle: "管理 Coding Agent 接入、上下文容量整理、缓存保活与诊断接收端。"
        )
        .monospacedDigit()

        VigilSegmentedPicker(
            options: DataSourcesSubtab.allCases,
            selection: navigation.dataSourcesSubtab,
            titleForOption: { $0.title },
            expands: false
        ) { subtab in
            navigation.selectDataSourcesSubtab(subtab)
        }
        .padding(.top, 12)

        switch navigation.dataSourcesSubtab {
        case .agents:
            AgentFleetSectionView(store: store, navigation: navigation)

            ContextPolicySectionView(store: store, navigation: navigation)
                .id(SettingsNavigationModel.contextPolicyAnchorId)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(
                            isContextPolicyHighlighted ? PulsePalette.sky.opacity(0.36) : Color.clear,
                            lineWidth: 1.5
                        )
                        .padding(.top, 36)
                )
                .task(id: navigation.highlightedContextPolicyNonce) {
                    let nonce = navigation.highlightedContextPolicyNonce
                    guard nonce > 0 else { return }
                    withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
                        isContextPolicyHighlighted = true
                    }
                    try? await Task.sleep(nanoseconds: 2_400_000_000)
                    guard !Task.isCancelled, navigation.highlightedContextPolicyNonce == nonce else { return }
                    withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                        isContextPolicyHighlighted = false
                    }
                }

            let hooksSummary = LocalHooksSectionView.disclosureSummary(for: store)
            let otlpSummary = OtlpReceiverSectionView.disclosureSummary(for: store)
            VigilSettingsSection("诊断与运行策略（按需展开）") {
                VigilDisclosureRow(
                    title: "本机 Hook 盘点与冲突治理",
                    summary: hooksSummary.text,
                    summaryTint: hooksSummary.hasConflicts ? PulsePalette.amber : PulsePalette.emerald,
                    isExpanded: $isLocalHooksExpanded
                ) {
                    LocalHooksSectionView(store: store, embeddedInDisclosure: true)
                }

                VigilSettingsDivider()

                VigilDisclosureRow(
                    title: "异常自动重试",
                    summary: autoRetrySummary,
                    isExpanded: $isAutoRetryExpanded
                ) {
                    AutoRetrySettingsSection(store: store, navigation: navigation, embeddedInDisclosure: true)
                }

                VigilSettingsDivider()

                VigilDisclosureRow(
                    title: "OTLP 遥测接收端",
                    summary: otlpSummary,
                    isExpanded: $isOtlpReceiverExpanded
                ) {
                    OtlpReceiverSectionView(store: store, embeddedInDisclosure: true)
                }
            }
            .onAppear {
                if !hasInitializedHooksExpansion {
                    hasInitializedHooksExpansion = true
                    isLocalHooksExpanded = hooksSummary.hasConflicts
                }
                applyPendingToolsDisclosureIfNeeded()
            }
            .onChange(of: navigation.toolsDisclosureNonce) { _, _ in
                applyPendingToolsDisclosureIfNeeded()
            }

        case .models:
            LlmSettingsView(store: store, showPageHeader: false)
        }
    }

    private func applyPendingToolsDisclosureIfNeeded() {
        guard let key = navigation.consumePendingToolsDisclosure() else { return }
        switch key {
        case "localHooks":
            isLocalHooksExpanded = true
        case "autoRetry":
            isAutoRetryExpanded = true
        case "otlpReceiver":
            isOtlpReceiverExpanded = true
        default:
            break
        }
    }
}

enum AutoRetryMergedOption: Hashable, CaseIterable, Identifiable {
    case off
    case limit(AutoRetryLimitPreset)

    static let allCases: [AutoRetryMergedOption] = [.off] + AutoRetryLimitPreset.allCases.map(Self.limit)

    var id: Self { self }

    var title: String {
        switch self {
        case .off:
            return "关闭"
        case .limit(let preset):
            return preset.title
        }
    }

    @MainActor
    static func current(from store: PulseStore) -> AutoRetryMergedOption {
        store.autoRetryEnabled ? .limit(store.autoRetryLimitPreset) : .off
    }

    @MainActor
    static func apply(_ option: AutoRetryMergedOption, to store: PulseStore) {
        switch option {
        case .off:
            store.setAutoRetryEnabled(false, showFeedbackToast: false)
        case .limit(let preset):
            store.setAutoRetryLimitPreset(preset)
            store.setAutoRetryEnabled(true, showFeedbackToast: false)
        }
    }
}

/// 独立隔离的异常自动重试设置区块，避免 DataSourcesSettingsTab 订阅自动重试状态。
struct AutoRetrySettingsSection: View {
    let store: PulseStore
    var navigation: SettingsNavigationModel? = nil
    var embeddedInDisclosure: Bool = false

    @ViewBuilder
    private var controlsContent: some View {
        VigilSettingsRow(
            title: "网络闪断静默自动重试",
            description: "Antigravity 断网或服务繁忙时自动重试",
            tooltip: "失败后依次间隔 2.5s、8s、18s 重试，恢复稳定后自动重置次数。"
        ) {
            VigilSegmentedPicker(
                options: AutoRetryMergedOption.allCases,
                selection: AutoRetryMergedOption.current(from: store),
                titleForOption: \.title,
                expands: false
            ) { option in
                AutoRetryMergedOption.apply(option, to: store)
            }
            .accessibilityLabel("网络闪断静默自动重试")
        }

        if let navigation {
            VigilSettingsDivider()
            VigilSettingsRow(
                title: "重试审计记录",
                description: store.autoRetryAudit.totalTriggeredCount > 0
                    ? "累计已帮重试 \(store.autoRetryAudit.totalTriggeredCount) 次 · 今日 \(store.autoRetryAudit.todayTriggeredCount()) 次"
                    : "暂未触发过自动重试"
            ) {
                VigilGhostLinkButton(title: "查看重试审计 ›", icon: nil, tint: PulsePalette.sky) {
                    navigation.openAuditCenter(subtab: .hygieneAudit)
                }
            }
        }
    }

    var body: some View {
        if embeddedInDisclosure {
            controlsContent
        } else {
            VigilSettingsSection("异常自动重试") {
                controlsContent
                if navigation == nil {
                    VigilSettingsDivider()
                    AutoRetryAuditSettingsSection(store: store)
                }
            }
        }
    }
}

/// 异常自动重试审计记录区块（展示累计次数、今日次数及可折叠最近明细；供审计与成效中心嵌入）。
struct AutoRetryAuditSettingsSection: View {
    let store: PulseStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = false
    @State private var isChevronHovered = false
    @State private var isConfirmingClear = false
    @State private var confirmResetTask: Task<Void, Never>?

    init(store: PulseStore) {
        self.store = store
    }

    private var audit: AutoRetryAuditSnapshot {
        store.autoRetryAudit
    }

    private var todayCount: Int {
        audit.todayTriggeredCount()
    }

    private var summaryDescription: String {
        guard audit.totalTriggeredCount > 0 else {
            return "暂未触发过自动重试"
        }
        var parts = ["累计已帮重试 \(audit.totalTriggeredCount) 次", "今日 \(todayCount) 次"]
        if audit.recoveredRoundCount > 0 {
            parts.append("已恢复 \(audit.recoveredRoundCount) 轮")
        }
        if audit.exhaustedRoundCount > 0 {
            parts.append("达上限 \(audit.exhaustedRoundCount) 轮")
        }
        return parts.joined(separator: " · ")
    }

    private var displayedEntries: [AutoRetryAuditEntry] {
        Array(audit.recentEntries.prefix(10))
    }

    var body: some View {
        VStack(spacing: 0) {
            VigilSettingsRow(
                title: "重试审计记录",
                description: summaryDescription
            ) {
                HStack(spacing: 8) {
                    Text("累计 \(audit.totalTriggeredCount) 次")
                        .font(VigilSettingsTypography.captionMedium)
                        .monospacedDigit()
                        .foregroundStyle(
                            audit.totalTriggeredCount > 0
                                ? PulsePalette.emerald
                                : VigilSettingsTheme.metaText
                        )
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(
                            Capsule(style: .continuous)
                                .fill(
                                    audit.totalTriggeredCount > 0
                                        ? PulsePalette.emerald.opacity(0.14)
                                        : Color.white.opacity(0.06)
                                )
                        )

                    if !audit.recentEntries.isEmpty {
                        Button {
                            withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                                isExpanded.toggle()
                                if !isExpanded {
                                    resetClearConfirmation()
                                }
                            }
                        } label: {
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(
                                    isExpanded
                                        ? Color.white.opacity(isChevronHovered ? 0.90 : 0.66)
                                        : Color.white.opacity(isChevronHovered ? 0.96 : 0.78)
                                )
                                .frame(width: 24, height: 24)
                                .background(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .fill(
                                            Color.white.opacity(
                                                isExpanded
                                                    ? (isChevronHovered ? 0.08 : 0.04)
                                                    : (isChevronHovered ? 0.12 : 0.065)
                                            )
                                        )
                                        .overlay(
                                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                .stroke(
                                                    Color.white.opacity(
                                                        isExpanded
                                                            ? (isChevronHovered ? 0.15 : 0.07)
                                                            : (isChevronHovered ? 0.20 : 0.10)
                                                    ),
                                                    lineWidth: 1
                                                )
                                        )
                                )
                        }
                        .buttonStyle(.plain)
                        .onHover { isChevronHovered = $0 }
                        .accessibilityLabel(isExpanded ? "收起重试明细" : "展开重试明细")
                    }
                }
            }

            VigilCollapsibleSubRow(isVisible: isExpanded && !audit.recentEntries.isEmpty) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .center) {
                        Text("最近 \(displayedEntries.count) 条")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.subsectionTitle)

                        Spacer(minLength: 8)

                        Button {
                            if isConfirmingClear {
                                resetClearConfirmation()
                                withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                                    isExpanded = false
                                }
                                store.clearAutoRetryAudit()
                            } else {
                                armClearConfirmation()
                            }
                        } label: {
                            Text(isConfirmingClear ? "确认清空" : "清空记录")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(
                                    isConfirmingClear
                                        ? PulsePalette.amber
                                        : VigilSettingsTheme.rowDescription
                                )
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .fill(
                                            isConfirmingClear
                                                ? PulsePalette.amber.opacity(0.14)
                                                : Color.white.opacity(0.05)
                                        )
                                )
                        }
                        .buttonStyle(.plain)
                    }

                    VStack(spacing: 4) {
                        ForEach(displayedEntries) { entry in
                            HStack(spacing: 8) {
                                Circle()
                                    .fill(outcomeColor(entry.outcome))
                                    .frame(width: 6, height: 6)

                                Text(entry.projectName)
                                    .font(VigilSettingsTypography.body)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .lineLimit(1)
                                    .truncationMode(.tail)

                                Text("第 \(entry.attempt)/\(entry.maxAttempts) 次 · \(entry.path.shortLabel)")
                                    .font(VigilSettingsTypography.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .lineLimit(1)

                                Spacer(minLength: 8)

                                Text(entry.outcome.label)
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(outcomeColor(entry.outcome))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(outcomeColor(entry.outcome).opacity(0.14))
                                    )

                                Text(Self.formatTimestamp(entry.timestampMs))
                                    .font(VigilSettingsTypography.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .frame(minWidth: 68, alignment: .trailing)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .fill(VigilSettingsTheme.insetSurface)
                            )
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
        .onDisappear {
            resetClearConfirmation()
        }
    }

    private func outcomeColor(_ outcome: AutoRetryAuditOutcome) -> Color {
        switch outcome {
        case .recovered:
            return PulsePalette.emerald
        case .triggered:
            return PulsePalette.sky
        case .exhausted:
            return PulsePalette.amber
        }
    }

    private func armClearConfirmation() {
        confirmResetTask?.cancel()
        withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
            isConfirmingClear = true
        }
        confirmResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_500_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
                isConfirmingClear = false
            }
            confirmResetTask = nil
        }
    }

    private func resetClearConfirmation() {
        confirmResetTask?.cancel()
        confirmResetTask = nil
        isConfirmingClear = false
    }

    private static func formatTimestamp(_ timestampMs: Double, now: Date = Date(), calendar: Calendar = .current) -> String {
        let date = Date(timeIntervalSince1970: timestampMs / 1000.0)
        let components = calendar.dateComponents([.month, .day, .hour, .minute], from: date)
        guard let month = components.month,
              let day = components.day,
              let hour = components.hour,
              let minute = components.minute
        else {
            return "--"
        }
        if calendar.isDate(date, inSameDayAs: now) {
            return String(format: "%02d:%02d", hour, minute)
        }
        if calendar.isDateInYesterday(date) {
            return String(format: "昨天 %02d:%02d", hour, minute)
        }
        return String(format: "%02d-%02d %02d:%02d", month, day, hour, minute)
    }
}

/// 独立隔离的工具总览与一体式接入工作台：
/// 1. 绝不在 `body` 直接订阅高频 `store.sessions`，杜绝实时会话心跳拖累整页滚动掉帧；
/// 2. 选中行切换仅重绘本区块，不波及下方的上下文容量、自动重试与后台守护区块。
private struct AgentFleetSectionView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilSettingsWindowVisible) private var settingsWindowVisible

    @State private var selectedSourceId: String?
    @State private var searchQuery = ""
    @State private var isUndetectedExpanded = false
    @State private var fallbackUsageByBrand: [String: DataSourcesSessionGrouping.GroupedBrandUsage] = [:]
    @State private var copiedDiagnosticsBanner = false
    @State private var copiedDiagnosticSourceId: String?
    @State private var diagnosticCopyResetTask: Task<Void, Never>?
    @State private var confirmingUninstallHookToolId: String?
    @State private var stageGazeTracker = OpticalEyesGazeTracker()
    @State private var previewEmotion: OpticalEyeEmotion = .working

    private static let previewEmotions: [OpticalEyeEmotion] = [
        .idle,
        .working,
        .waiting,
        .alert,
        .suspicious,
        .verified,
        .happy,
        .sleep,
    ]

    private static func previewLabel(for emotion: OpticalEyeEmotion) -> String {
        switch emotion {
        case .idle: return "值守"
        case .working: return "执行"
        case .waiting: return "待批"
        case .alert: return "急刹"
        case .suspicious: return "抓作弊"
        case .verified: return "验真"
        case .happy: return "开心"
        case .sleep: return "休眠"
        }
    }

    var body: some View {
        let sources = orderedAgentSources
        let resolvedUsageBySourceId = Dictionary(
            uniqueKeysWithValues: sources.map { source in
                (source.id, resolvedUsage(for: source, groupedUsageByBrand: fallbackUsageByBrand))
            }
        )
        let tokenCountBySourceId = resolvedUsageBySourceId.mapValues(\.totalTokens)
        let driftedSources = sources.filter { $0.hookDrifted && !$0.hookInstalled }
        let degradedHealthItems: [(source: AgentSourceStatus, health: AdapterHealthStatus)] = sources.compactMap { source in
            guard (source.monitoringEnabled || source.detectedOnDisk || source.activeSessionCount > 0),
                  let health = store.effectiveAdapterHealth(for: source),
                  health.isDegraded else {
                return nil
            }
            return (source, health)
        }

        let trimmedQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let isSearching = !trimmedQuery.isEmpty
        let filteredSources: [AgentSourceStatus] = isSearching
            ? sources.filter { source in
                let meta = metadata(for: source)
                return meta.title.localizedCaseInsensitiveContains(trimmedQuery)
                    || source.id.localizedCaseInsensitiveContains(trimmedQuery)
                    || meta.description.localizedCaseInsensitiveContains(trimmedQuery)
            }
            : sources

        let split = AgentFleetWorkbenchPolicy.splitUndetectedSources(
            filteredSources,
            focusedSourceId: navigation.focusedSourceId,
            isSearching: isSearching
        )
        let resolvedSelectedId = AgentFleetWorkbenchPolicy.resolveSelectedSourceId(
            in: sources,
            focusedSourceId: navigation.focusedSourceId,
            currentSelectionId: selectedSourceId,
            tokenCountBySourceId: tokenCountBySourceId
        )
        let selectedSource = sources.first(where: { $0.id == resolvedSelectedId }) ?? sources.first

        VStack(alignment: .leading, spacing: 0) {
            if !degradedHealthItems.isEmpty {
                adapterHealthBanner(degradedHealthItems)
                    .padding(.top, 14)
            }

            if !driftedSources.isEmpty {
                agentHookDriftBanner(driftedSources)
                    .padding(.top, 12)
            }

            Text("Coding Agent 接入")
                .font(VigilSettingsTypography.sectionTitle)
                .foregroundStyle(VigilSettingsTheme.sectionTitle)
                .padding(.top, degradedHealthItems.isEmpty && driftedSources.isEmpty ? 20 : 28)
                .padding(.bottom, 10)
                .padding(.horizontal, 2)

            agentFleetWorkbench(
                allSources: sources,
                primarySources: split.primary,
                undetectedSources: split.undetected,
                shouldSplitUndetected: split.shouldSplit,
                isSearching: isSearching,
                selectedSource: selectedSource,
                usageBySourceId: resolvedUsageBySourceId,
                groupedUsageByBrand: fallbackUsageByBrand
            )
            .id("tour-agent-fleet")
        }
        .onAppear {
            fallbackUsageByBrand = DataSourcesSessionGrouping.groupedUsage(from: store.sessions)
            if let focused = navigation.focusedSourceId {
                selectedSourceId = focused
                if split.undetected.contains(where: { $0.id == focused }) {
                    isUndetectedExpanded = true
                }
            }
        }
        .onChange(of: store.agentSources) { _, nextSources in
            guard nextSources.contains(where: { $0.usage == nil }) else { return }
            fallbackUsageByBrand = DataSourcesSessionGrouping.groupedUsage(from: store.sessions)
        }
        .onChange(of: navigation.focusedSourceId) { _, newFocused in
            guard let newFocused else { return }
            selectedSourceId = newFocused
            if split.undetected.contains(where: { $0.id == newFocused }) {
                isUndetectedExpanded = true
            }
        }
        .task(id: navigation.focusedSourceNonce) {
            let nonce = navigation.focusedSourceNonce
            guard nonce > 0, let focused = navigation.focusedSourceId else { return }
            selectedSourceId = focused
            try? await Task.sleep(nanoseconds: 2_400_000_000)
            guard !Task.isCancelled, navigation.focusedSourceNonce == nonce else { return }
            withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                navigation.focusedSourceId = nil
            }
        }
        .onChange(of: selectedSourceId) { _, _ in
            confirmingUninstallHookToolId = nil
        }
        .onChange(of: store.inFlightSourceIds) { _, next in
            if let confirming = confirmingUninstallHookToolId, next.contains(confirming) {
                confirmingUninstallHookToolId = nil
            }
        }
        .onDisappear {
            confirmingUninstallHookToolId = nil
        }
    }

    // MARK: - 多源管理视图

    private struct AgentSourceMetadata {
        let title: String
        let description: String
    }

    private static let canonicalOrder: [String] = [
        ManagedAgentSourceId.claudeCode.rawValue,
        ManagedAgentSourceId.codex.rawValue,
        ManagedAgentSourceId.workbuddy.rawValue,
        ManagedAgentSourceId.antigravity.rawValue,
        ManagedAgentSourceId.pi.rawValue,
        ManagedAgentSourceId.dsh.rawValue,
        "copilot",
    ]

    private var orderedAgentSources: [AgentSourceStatus] {
        let byId = Dictionary(uniqueKeysWithValues: store.agentSources.map { ($0.id, $0) })
        let fallbackById = Dictionary(uniqueKeysWithValues: PulseStore.defaultAgentSources.map { ($0.id, $0) })
        var result: [AgentSourceStatus] = []
        for id in Self.canonicalOrder {
            if let live = byId[id] {
                result.append(live)
            } else if let fallback = fallbackById[id] {
                result.append(fallback)
            }
        }
        for source in store.agentSources where !Self.canonicalOrder.contains(source.id) {
            result.append(source)
        }
        return result
    }

    private func metadata(for source: AgentSourceStatus) -> AgentSourceMetadata {
        switch source.id {
        case ManagedAgentSourceId.claudeCode.rawValue:
            return AgentSourceMetadata(
                title: "Claude Code",
                description: "监听 ~/.claude/projects 会话日志；安装 Hook 后支持在灵动岛直接审批授权与回答问题。"
            )
        case ManagedAgentSourceId.codex.rawValue:
            return AgentSourceMetadata(
                title: "OpenAI Codex",
                description: "监听 ~/.codex/sessions 命令行与桌面端日志；安装 hooks.json 后支持在灵动岛确认授权。"
            )
        case ManagedAgentSourceId.workbuddy.rawValue:
            return AgentSourceMetadata(
                title: "WorkBuddy",
                description: "监听 ~/.workbuddy/projects 会话与任务日志；安装 settings.json Hook 后支持在灵动岛审批与问答。"
            )
        case ManagedAgentSourceId.antigravity.rawValue:
            return AgentSourceMetadata(
                title: "Antigravity",
                description: "监听会话日志与后台任务；安装 PreToolUse Hook 后支持在灵动岛问答与拦截高危命令。"
            )
        case ManagedAgentSourceId.pi.rawValue:
            return AgentSourceMetadata(
                title: "Pi Coding Agent",
                description: "监听 ~/.pi/agent/sessions 会话日志；支持安装 Vigil 心跳与高危命令拦截扩展。"
            )
        case ManagedAgentSourceId.dsh.rawValue:
            return AgentSourceMetadata(
                title: "DeepSeek Harness",
                description: "监听 ~/.dsh/sessions 会话日志；支持安装兼容 Hook 进行灵动岛审批与外观切换。"
            )
        case ManagedAgentSourceId.copilot.rawValue:
            return AgentSourceMetadata(
                title: "GitHub Copilot",
                description: "监听 ~/.copilot/session-state 会话日志；安装 hooks/vigil.json 后支持规则拦截与状态同步。"
            )
        default:
            return AgentSourceMetadata(
                title: AgentBrand.displayName(for: source.id),
                description: source.hookConfigPath ?? "只读监听该工具的本地会话日志。"
            )
        }
    }

    private func sourceStatusBadge(for source: AgentSourceStatus) -> (title: String, tint: Color) {
        if source.activeSessionCount > 0 {
            return ("运行中 \(source.activeSessionCount)", PulsePalette.emerald)
        }
        if source.detectedOnDisk {
            return ("已就绪", Color.white.opacity(0.68))
        }
        return ("未安装", VigilSettingsTheme.metaText)
    }

    // MARK: - 顶部全员用量总览条 + 一体式工具清单与光学眼眸展台

    private struct ResolvedAgentUsage {
        let trackedSessions: Int
        let totalTurns: Int
        let totalActions: Int
        let totalTokens: Int
        let outputTokens: Int
        let lastActivityAt: Double?
        let latestModel: String?
    }

    private func resolvedUsage(
        for source: AgentSourceStatus,
        groupedUsageByBrand: [String: DataSourcesSessionGrouping.GroupedBrandUsage]
    ) -> ResolvedAgentUsage {
        let brandKey = DataSourcesSessionGrouping.normalizedBrandKey(for: source.id)
        let sessionMetrics = groupedUsageByBrand[brandKey]
        let backend = source.usage

        let backendModel = backend?.latestModel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedModel = (backendModel?.isEmpty == false ? backendModel : nil) ?? sessionMetrics?.latestModel

        return ResolvedAgentUsage(
            trackedSessions: (backend?.trackedSessions ?? 0) > 0 ? backend!.trackedSessions : (sessionMetrics?.sessionCount ?? 0),
            totalTurns: (backend?.totalTurns ?? 0) > 0 ? backend!.totalTurns : (sessionMetrics?.totalTurns ?? 0),
            totalActions: (backend?.totalActions ?? 0) > 0 ? backend!.totalActions : (sessionMetrics?.totalActions ?? 0),
            totalTokens: (backend?.totalTokens ?? 0) > 0 ? backend!.totalTokens : (sessionMetrics?.totalTokens ?? 0),
            outputTokens: (backend?.outputTokens ?? 0) > 0 ? backend!.outputTokens : (sessionMetrics?.outputTokens ?? 0),
            lastActivityAt: backend?.lastActivityAt ?? sessionMetrics?.lastActivityAt,
            latestModel: resolvedModel
        )
    }

    private func formattedTokenCount(_ tokens: Int) -> String {
        guard tokens > 0 else { return "--" }
        if tokens >= 1_000_000_000 {
            return String(format: "%.1fB", Double(tokens) / 1_000_000_000.0)
        }
        if tokens >= 1_000_000 {
            return String(format: "%.1fM", Double(tokens) / 1_000_000.0)
        }
        if tokens >= 10_000 {
            return "\(Int((Double(tokens) / 1_000.0).rounded()))K"
        }
        if tokens >= 1_000 {
            return String(format: "%.1fK", Double(tokens) / 1_000.0)
        }
        return "\(tokens)"
    }

    private func formattedRelativeTime(_ timestamp: Double?, isActive: Bool) -> (text: String, tint: Color) {
        if isActive {
            return ("运行中", PulsePalette.emerald)
        }
        guard let timestamp, timestamp > 0, timestamp.isFinite else {
            return ("--", VigilSettingsTheme.rowDescription)
        }
        let seconds = timestamp > 1_000_000_000_000 ? timestamp / 1000.0 : timestamp
        let delta = max(0, Date().timeIntervalSince1970 - seconds)
        if delta < 60 {
            return ("刚刚", VigilSettingsTheme.bodyEmphasis)
        }
        if delta < 3600 {
            return ("\(Int(delta / 60))m 前", VigilSettingsTheme.bodyEmphasis)
        }
        if delta < 86400 {
            return ("\(Int(delta / 3600))h 前", VigilSettingsTheme.rowDescription)
        }
        return ("\(Int(delta / 86400))d 前", VigilSettingsTheme.rowDescription)
    }

    private func adapterHealthBadgeTitle(for health: AdapterHealthStatus) -> String {
        switch health.state {
        case .permissionDenied:
            return "权限不足"
        case .schemaMismatch:
            return "格式变动"
        case .degraded:
            return "连接降级"
        case .healthy:
            return "正常"
        }
    }

    private func adapterHealthDisplayMessage(for health: AdapterHealthStatus) -> String {
        if let msg = health.message?.trimmingCharacters(in: .whitespacesAndNewlines), !msg.isEmpty {
            return msg
        }
        switch health.state {
        case .permissionDenied:
            return "权限不足，请检查系统授权状态"
        case .schemaMismatch:
            return "数据格式变动，部分监控字段可能无法解析"
        case .degraded:
            return "状态异常，连接稳定性下降"
        case .healthy:
            return "运行正常"
        }
    }

    private func buildAdapterHealthDiagnosticSummary(
        for items: [(source: AgentSourceStatus, health: AdapterHealthStatus)]
    ) -> String {
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let entries: [[String: Any]] = items.map { item in
            var dict: [String: Any] = [
                "sourceId": item.source.id,
                "state": item.health.state.rawValue,
                "message": adapterHealthDisplayMessage(for: item.health),
                "consecutiveFailures": item.health.consecutiveFailures,
                "timestamp": timestamp,
            ]
            if let code = item.health.code, !code.isEmpty {
                dict["code"] = code
            }
            return dict
        }
        let payload: [String: Any] = [
            "timestamp": timestamp,
            "sources": entries,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys]),
           let formatted = String(data: data, encoding: .utf8) {
            return formatted
        }
        return items.map { item in
            "\(item.source.id) | \(item.health.state.rawValue) | \(item.health.code ?? "-") | failures=\(item.health.consecutiveFailures) | \(adapterHealthDisplayMessage(for: item.health)) | \(timestamp)"
        }.joined(separator: "\n")
    }

    private func copyAdapterHealthDiagnostics(
        _ items: [(source: AgentSourceStatus, health: AdapterHealthStatus)],
        sourceId: String? = nil
    ) {
        let text = buildAdapterHealthDiagnosticSummary(for: items)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)

        if let sourceId {
            copiedDiagnosticSourceId = sourceId
            copiedDiagnosticsBanner = false
        } else {
            copiedDiagnosticsBanner = true
            copiedDiagnosticSourceId = nil
        }

        diagnosticCopyResetTask?.cancel()
        diagnosticCopyResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled else { return }
            copiedDiagnosticsBanner = false
            copiedDiagnosticSourceId = nil
        }
    }

    // MARK: - 一体式工具清单与光学眼眸展台（Master-Detail Workbench）

    private func agentFleetWorkbench(
        allSources: [AgentSourceStatus],
        primarySources: [AgentSourceStatus],
        undetectedSources: [AgentSourceStatus],
        shouldSplitUndetected: Bool,
        isSearching: Bool,
        selectedSource: AgentSourceStatus?,
        usageBySourceId: [String: ResolvedAgentUsage],
        groupedUsageByBrand: [String: DataSourcesSessionGrouping.GroupedBrandUsage]
    ) -> some View {
        let panelShape = RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
        let showSearchBar = AgentFleetWorkbenchPolicy.shouldShowSearchBar(totalSourceCount: allSources.count)
        let visibleRowCount = primarySources.count + ((shouldSplitUndetected && isUndetectedExpanded) ? undetectedSources.count : 0)
        let useScrollableRoster = AgentFleetWorkbenchPolicy.shouldUseScrollableRoster(visibleRowCount: visibleRowCount)

        return HStack(alignment: .top, spacing: 0) {
            // 左栏：紧凑可扫读工具清单（支持未来多宿主自动搜索 + 高度封顶内滚动）
            VStack(alignment: .leading, spacing: 0) {
                rosterHeaderBar(
                    totalCount: allSources.count,
                    filteredCount: primarySources.count + undetectedSources.count,
                    showSearchBar: showSearchBar,
                    isSearching: isSearching
                )

                Rectangle()
                    .fill(VigilSettingsTheme.rowDivider)
                    .frame(height: 1)

                if useScrollableRoster {
                    ScrollView(.vertical, showsIndicators: true) {
                        rosterRowsStack(
                            primarySources: primarySources,
                            undetectedSources: undetectedSources,
                            shouldSplitUndetected: shouldSplitUndetected,
                            isSearching: isSearching,
                            selectedSourceId: selectedSource?.id,
                            usageBySourceId: usageBySourceId,
                            groupedUsageByBrand: groupedUsageByBrand
                        )
                    }
                    .frame(height: AgentFleetWorkbenchPolicy.rosterMaxScrollHeight)
                } else {
                    rosterRowsStack(
                        primarySources: primarySources,
                        undetectedSources: undetectedSources,
                        shouldSplitUndetected: shouldSplitUndetected,
                        isSearching: isSearching,
                        selectedSourceId: selectedSource?.id,
                        usageBySourceId: usageBySourceId,
                        groupedUsageByBrand: groupedUsageByBrand
                    )
                }
            }
            .frame(minWidth: 160, maxWidth: .infinity, alignment: .topLeading)

            // 右栏：OLED 光学镜面展台 + 精准详情操作区
            if let selectedSource {
                let selectedUsage = usageBySourceId[selectedSource.id]
                    ?? resolvedUsage(for: selectedSource, groupedUsageByBrand: groupedUsageByBrand)
                agentInspectorPane(source: selectedSource, usage: selectedUsage)
                    .frame(width: 328, alignment: .top)
            }
        }
        .background(alignment: .trailing) {
            if selectedSource != nil {
                Rectangle()
                    .fill(Color.white.opacity(0.07))
                    .frame(width: 1)
                    .padding(.trailing, 328)
            }
        }
        .background(panelShape.fill(VigilSettingsTheme.groupBackground))
        .overlay(
            panelShape.stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
        )
    }

    private func rosterHeaderBar(
        totalCount: Int,
        filteredCount: Int,
        showSearchBar: Bool,
        isSearching: Bool
    ) -> some View {
        HStack(alignment: .center, spacing: 8) {
            if showSearchBar {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    TextField("搜索工具", text: $searchQuery)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if isSearching {
                        Button {
                            searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(VigilSettingsTheme.codeSurface)
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .stroke(Color.white.opacity(0.08), lineWidth: 1)
                        )
                )
                .frame(maxWidth: 180)
            } else {
                HStack(spacing: 6) {
                    Text("已接入工具")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.subsectionTitle)
                    Text("\(totalCount)")
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
            }

            if showSearchBar && isSearching {
                Text("\(filteredCount)/\(totalCount)")
                    .font(VigilSettingsTypography.code)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
            }

            Spacer(minLength: 4)

            HStack(spacing: 12) {
                Text("用量")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.subsectionTitle)
                    .frame(width: 56, alignment: .trailing)

                Text("监听")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.subsectionTitle)
                    .frame(width: 32, alignment: .trailing)
            }
        }
        .padding(.leading, 18)
        .padding(.trailing, 12)
        .frame(height: 36)
        .background(
            UnevenRoundedRectangle(
                topLeadingRadius: VigilSettingsRadius.card,
                bottomLeadingRadius: 0,
                bottomTrailingRadius: 0,
                topTrailingRadius: 0,
                style: .continuous
            )
            .fill(Color.white.opacity(0.016))
        )
    }

    @ViewBuilder
    private func rosterRowsStack(
        primarySources: [AgentSourceStatus],
        undetectedSources: [AgentSourceStatus],
        shouldSplitUndetected: Bool,
        isSearching: Bool,
        selectedSourceId: String?,
        usageBySourceId: [String: ResolvedAgentUsage],
        groupedUsageByBrand: [String: DataSourcesSessionGrouping.GroupedBrandUsage]
    ) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if primarySources.isEmpty && undetectedSources.isEmpty {
                VStack(spacing: 8) {
                    Text(isSearching ? "未找到匹配的工具" : "暂无可展示工具")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                    if isSearching {
                        VigilGhostLinkButton(title: "清除搜索", icon: nil) {
                            searchQuery = ""
                        }
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 40)
            } else {
                ForEach(Array(primarySources.enumerated()), id: \.element.id) { index, source in
                    if index > 0 {
                        Rectangle()
                            .fill(Color.white.opacity(0.05))
                            .frame(height: 1)
                    }
                    rosterRow(
                        for: source,
                        isSelected: selectedSourceId == source.id,
                        isBottomEdgeRow: index == primarySources.count - 1 && !(shouldSplitUndetected && !undetectedSources.isEmpty),
                        usageBySourceId: usageBySourceId,
                        groupedUsageByBrand: groupedUsageByBrand
                    )
                }

                if shouldSplitUndetected && !undetectedSources.isEmpty {
                    Rectangle()
                        .fill(Color.white.opacity(0.06))
                        .frame(height: 1)

                    Button {
                        withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                            isUndetectedExpanded.toggle()
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: isUndetectedExpanded ? "chevron.down" : "chevron.right")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .frame(width: 12, alignment: .center)

                            Text("未在本机检测到")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)

                            Text("\(undetectedSources.count)")
                                .font(VigilSettingsTypography.code)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.regexText)

                            Spacer(minLength: 4)
                        }
                        .padding(.horizontal, 12)
                        .frame(height: 36)
                        .background(Color.white.opacity(0.012))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()

                    if isUndetectedExpanded {
                        ForEach(Array(undetectedSources.enumerated()), id: \.element.id) { index, source in
                            Rectangle()
                                .fill(Color.white.opacity(0.05))
                                .frame(height: 1)
                            rosterRow(
                                for: source,
                                isSelected: selectedSourceId == source.id,
                                isBottomEdgeRow: index == undetectedSources.count - 1,
                                usageBySourceId: usageBySourceId,
                                groupedUsageByBrand: groupedUsageByBrand
                            )
                        }
                    }
                }
            }
        }
    }

    private func rosterRow(
        for source: AgentSourceStatus,
        isSelected: Bool,
        isBottomEdgeRow: Bool,
        usageBySourceId: [String: ResolvedAgentUsage],
        groupedUsageByBrand: [String: DataSourcesSessionGrouping.GroupedBrandUsage]
    ) -> some View {
        let meta = metadata(for: source)
        let usage = usageBySourceId[source.id]
            ?? resolvedUsage(for: source, groupedUsageByBrand: groupedUsageByBrand)
        let health = store.effectiveAdapterHealth(for: source)
        let degradedHealth = (health?.isDegraded == true) ? health : nil
        let activity = formattedRelativeTime(usage.lastActivityAt, isActive: source.activeSessionCount > 0)
        let isFocused = navigation.focusedSourceId == source.id

        let usageText: String = {
            if usage.totalTokens > 0 {
                return formattedTokenCount(usage.totalTokens)
            }
            if activity.text != "--" {
                return activity.text
            }
            return "—"
        }()

        let statusHint: (text: String, dot: Color?, textColor: Color)? = {
            if let degradedHealth {
                return (adapterHealthBadgeTitle(for: degradedHealth), PulsePalette.amber, PulsePalette.amber)
            }
            if source.activeSessionCount > 0 {
                return ("运行中 \(source.activeSessionCount)", PulsePalette.emerald, PulsePalette.emerald.opacity(0.92))
            }
            if source.hookDrifted && !source.hookInstalled {
                return ("待恢复", PulsePalette.amber, PulsePalette.amber.opacity(0.90))
            }
            if source.hookSupported && !source.hookInstalled && source.detectedOnDisk {
                return ("未装 Hook", PulsePalette.sky, PulsePalette.sky.opacity(0.86))
            }
            if source.detectedOnDisk {
                if source.id == ManagedAgentSourceId.pi.rawValue {
                    return ("原生保活", PulsePalette.emerald, PulsePalette.emerald.opacity(0.86))
                }
                if source.id == ManagedAgentSourceId.antigravity.rawValue,
                   store.cacheKeepaliveAudit?.agySidecarStatus == .running {
                    return ("Sidecar 就绪", PulsePalette.emerald, PulsePalette.emerald.opacity(0.86))
                }
            }
            if !source.detectedOnDisk {
                return ("未安装", nil, VigilSettingsTheme.regexText)
            }
            return nil
        }()

        return AgentRosterRowView(
            sourceId: source.id,
            title: meta.title,
            isDetected: source.detectedOnDisk,
            isSelected: isSelected,
            isFocused: isFocused,
            isBottomEdgeRow: isBottomEdgeRow,
            isMonitoringEnabled: source.monitoringEnabled,
            usageText: usageText,
            hasTokens: usage.totalTokens > 0,
            statusHintText: statusHint?.text,
            statusDotColor: statusHint?.dot,
            statusTextColor: statusHint?.textColor ?? VigilSettingsTheme.metaText,
            onSelect: {
                selectedSourceId = source.id
            },
            onToggleMonitoring: { enabled in
                store.setAgentSourceMonitoring(sourceId: source.id, enabled: enabled)
            }
        )
        .id("agent-source-\(source.id)")
    }

    private func agentInspectorPane(
        source: AgentSourceStatus,
        usage: ResolvedAgentUsage
    ) -> some View {
        let meta = metadata(for: source)
        let badge = sourceStatusBadge(for: source)
        let health = store.effectiveAdapterHealth(for: source)
        let degradedHealth = (health?.isDegraded == true) ? health : nil
        let isHookInFlight = store.inFlightSourceIds.contains(source.id)
        let feedback = store.lastSourceControlResult?.sourceId == source.id ? store.lastSourceControlResult : nil
        let activity = formattedRelativeTime(usage.lastActivityAt, isActive: source.activeSessionCount > 0)
        let instructionSpec = AgentInstructionFileSpecCache.resolve(
            sourceId: source.id,
            harnessPackPath: source.harnessPackPath
        )

        return VStack(alignment: .leading, spacing: 0) {
            // 顶部深邃 OLED 光学镜面展台（支持视线跟随与 8 态物理眼睑实时预览）
            inspectorShowcaseStage(source: source)
                .frame(maxWidth: .infinity)
                .frame(height: 184)

            // 下半区：克制仪器铭牌 + 对齐指标 + 统一控制行
            VStack(alignment: .leading, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(meta.title)
                            .font(VigilSettingsTypography.cardTitle)
                            .foregroundStyle(VigilSettingsTheme.cardTitle)
                            .lineLimit(1)

                        Spacer(minLength: 4)

                        HStack(spacing: 5) {
                            Circle()
                                .fill(degradedHealth != nil ? PulsePalette.amber : badge.tint)
                                .frame(width: 5.5, height: 5.5)
                            Text(degradedHealth.map { adapterHealthBadgeTitle(for: $0) } ?? badge.title)
                                .font(VigilSettingsTypography.captionMedium)
                                .monospacedDigit()
                                .foregroundStyle(
                                    degradedHealth != nil
                                        ? PulsePalette.amber
                                        : (source.activeSessionCount > 0
                                            ? PulsePalette.emerald.opacity(0.92)
                                            : VigilSettingsTheme.metaText)
                                )
                        }
                        .fixedSize(horizontal: true, vertical: false)
                    }

                    Text(meta.description)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(3)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Rectangle()
                    .fill(VigilSettingsTheme.rowDivider)
                    .frame(height: 1)

                // 对齐读数区（统一 monospacedDigit + 右对齐）
                VStack(alignment: .leading, spacing: 5) {
                    inspectorMetricRow(
                        label: "近期用量",
                        value: formattedInspectorUsageSummary(usage),
                        valueColor: (usage.totalTokens > 0 || usage.totalTurns > 0)
                            ? VigilSettingsTheme.bodyEmphasis
                            : VigilSettingsTheme.regexText
                    )

                    if let model = usage.latestModel, !model.isEmpty {
                        inspectorMetricRow(
                            label: "当前模型",
                            value: model,
                            valueColor: VigilSettingsTheme.rowDescription,
                            truncation: .middle
                        )
                    }

                    inspectorMetricRow(
                        label: "最近活跃",
                        value: activity.text == "--" ? "—" : activity.text,
                        valueColor: activity.text == "--" ? VigilSettingsTheme.regexText : activity.tint
                    )

                    if source.detectedOnDisk, source.id == ManagedAgentSourceId.pi.rawValue {
                        inspectorMetricRow(
                            label: "缓存保活",
                            value: "原生无感保活",
                            valueColor: PulsePalette.emerald.opacity(0.92)
                        )
                    } else if source.detectedOnDisk,
                              source.id == ManagedAgentSourceId.antigravity.rawValue,
                              store.cacheKeepaliveAudit?.agySidecarStatus == .running {
                        inspectorMetricRow(
                            label: "缓存保活",
                            value: "Sidecar 就绪",
                            valueColor: PulsePalette.emerald.opacity(0.92)
                        )
                    }
                }

                if let degradedHealth {
                    let message = adapterHealthDisplayMessage(for: degradedHealth)
                    let isCardCopied = copiedDiagnosticSourceId == source.id
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(PulsePalette.amber)
                                .padding(.top, 1)
                            Text(message)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(PulsePalette.amber.opacity(0.94))
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        HStack {
                            Spacer(minLength: 0)
                            Button {
                                copyAdapterHealthDiagnostics([(source: source, health: degradedHealth)], sourceId: source.id)
                            } label: {
                                Text(isCardCopied ? "已复制" : "复制诊断信息")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(isCardCopied ? PulsePalette.emerald : VigilSettingsTheme.rowDescription)
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                        }
                    }
                    .padding(8)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(PulsePalette.amber.opacity(0.08))
                            .overlay(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .stroke(PulsePalette.amber.opacity(0.24), lineWidth: 1)
                            )
                    )
                }

                Spacer(minLength: 0)

                Rectangle()
                    .fill(VigilSettingsTheme.rowDivider)
                    .frame(height: 1)

                // 底部统一控制行（对齐左标签 + 右控件，彻底解决长文件名挤压）
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .center, spacing: 8) {
                        Text("Hook")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.metaText)

                        Spacer(minLength: 8)

                        if source.hookSupported {
                            compactHookChip(for: source, isInFlight: isHookInFlight)
                        } else {
                            Text("只读监听")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.regexText)
                        }
                    }

                    if let instructionSpec {
                        HStack(alignment: .center, spacing: 8) {
                            Text("全局指令")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)

                            Spacer(minLength: 8)

                            MascotInstructionFileButton(spec: instructionSpec)
                        }
                    }

                    if let feedback, let message = feedback.message, !message.isEmpty {
                        feedbackLine(feedback: feedback, message: message, lineLimit: 2)
                            .padding(.top, 2)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 12)
        }
    }

    private func inspectorShowcaseStage(source: AgentSourceStatus) -> some View {
        let stageTopShape = UnevenRoundedRectangle(
            topLeadingRadius: 0,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: VigilSettingsRadius.card,
            style: .continuous
        )
        let specimen = OpticalEyeSpecimen.resolve(
            agentType: source.id,
            fallback: store.opticalEyeFallbackArchetype
        )

        return ZStack {
            // 纯深邃 OLED 光学镜面底板（零光晕、零模糊）
            stageTopShape
                .fill(Color.black)

            VStack(spacing: 0) {
                // 顶部：光学原型名 + 渲染引擎紧凑切换条
                HStack(alignment: .center, spacing: 8) {
                    Text(specimen.displayName)
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.5))
                        .lineLimit(1)

                    Spacer(minLength: 8)

                    HStack(spacing: 2) {
                        stageEnginePill(title: "扫描线", engine: .scanline)
                        stageEnginePill(title: "点阵", engine: .dotMatrix)
                    }
                    .padding(2)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.white.opacity(0.08))
                    )
                }
                .padding(.horizontal, 12)
                .padding(.top, 10)

                Spacer(minLength: 4)

                OpticalEyesView(
                    specimen: specimen,
                    emotion: previewEmotion,
                    engine: store.opticalEyeRenderEngine,
                    width: 176,
                    height: 96,
                    isVisible: settingsWindowVisible && navigation.selectedTab == .toolsAndRuntime,
                    gazeEnabled: store.opticalEyesGazeEnabled
                )
                .help(specimen.summary)

                Spacer(minLength: 4)

                // 底部：8 态物理眼睑实时预览胶囊行（单行不折行，>=11pt）
                HStack(spacing: 3) {
                    ForEach(Self.previewEmotions) { emotion in
                        let isSelected = previewEmotion == emotion
                        Button {
                            withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
                                previewEmotion = emotion
                            }
                        } label: {
                            Text(Self.previewLabel(for: emotion))
                                .font(.system(size: 11, weight: isSelected ? .semibold : .medium))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .foregroundStyle(
                                    isSelected
                                        ? Color.black.opacity(0.92)
                                        : Color.white.opacity(0.62)
                                )
                                .padding(.horizontal, 5)
                                .padding(.vertical, 3)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(isSelected ? Color.white.opacity(0.92) : Color.white.opacity(0.08))
                                )
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .accessibilityLabel("预览\(Self.previewLabel(for: emotion))情绪")
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 10)
            }
        }
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(Color.white.opacity(0.06))
                .frame(height: 1)
        }
        .opticalEyesGazeScope(tracker: stageGazeTracker, enabled: store.opticalEyesGazeEnabled)
    }

    private func stageEnginePill(title: String, engine: OpticalEyeRenderEngine) -> some View {
        let isSelected = store.opticalEyeRenderEngine == engine
        return Button {
            withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
                store.setOpticalEyeRenderEngine(engine)
            }
        } label: {
            Text(title)
                .font(.system(size: 11, weight: isSelected ? .semibold : .medium))
                .foregroundStyle(isSelected ? Color.white.opacity(0.95) : Color.white.opacity(0.56))
                .padding(.horizontal, 7)
                .padding(.vertical, 2.5)
                .background(
                    RoundedRectangle(cornerRadius: 4.5, style: .continuous)
                        .fill(isSelected ? Color.white.opacity(0.18) : Color.clear)
                )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .accessibilityLabel("切换为\(engine.title)")
    }

    private func inspectorMetricRow(
        label: String,
        value: String,
        valueColor: Color,
        truncation: Text.TruncationMode = .tail
    ) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .fixedSize(horizontal: true, vertical: false)

            Spacer(minLength: 8)

            Text(value)
                .font(VigilSettingsTypography.codeMedium)
                .monospacedDigit()
                .foregroundStyle(valueColor)
                .lineLimit(1)
                .truncationMode(truncation)
        }
    }

    private func formattedInspectorUsageSummary(_ usage: ResolvedAgentUsage) -> String {
        var parts: [String] = []
        if usage.totalTokens > 0 {
            parts.append(formattedTokenCount(usage.totalTokens))
        }
        if usage.totalTurns > 0 {
            parts.append("\(usage.totalTurns.formatted()) 轮")
        }
        if usage.totalActions > 0 {
            parts.append("\(usage.totalActions.formatted()) 步")
        }
        return parts.isEmpty ? "暂无会话记录" : parts.joined(separator: " · ")
    }

    private func compactConfigPath(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let home = NSHomeDirectory()
        if trimmed.hasPrefix(home) {
            return "~" + trimmed.dropFirst(home.count)
        }
        return trimmed
    }

    private func compactHookChip(for source: AgentSourceStatus, isInFlight: Bool) -> some View {
        CompactHookActionChip(
            isInstalled: source.hookInstalled,
            isInFlight: isInFlight,
            isDrifted: source.hookDrifted && !source.hookInstalled,
            configPath: compactConfigPath(source.hookConfigPath),
            isConfirmingUninstall: confirmingUninstallHookToolId == source.id,
            onRequestUninstallConfirm: {
                confirmingUninstallHookToolId = source.id
            },
            onCancelUninstallConfirm: {
                if confirmingUninstallHookToolId == source.id {
                    confirmingUninstallHookToolId = nil
                }
            }
        ) {
            confirmingUninstallHookToolId = nil
            store.toggleAgentSourceHook(sourceId: source.id, install: !source.hookInstalled)
        }
    }

    private func adapterHealthBanner(
        _ items: [(source: AgentSourceStatus, health: AdapterHealthStatus)]
    ) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(PulsePalette.amber)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 3) {
                ForEach(Array(items.enumerated()), id: \.element.source.id) { _, item in
                    let title = metadata(for: item.source).title
                    let stateBadge = adapterHealthBadgeTitle(for: item.health)
                    let message = adapterHealthDisplayMessage(for: item.health)
                    Text("\(title)（\(stateBadge)）：\(message)")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            VigilActionButton(
                title: copiedDiagnosticsBanner ? "已复制" : "复制诊断信息",
                icon: copiedDiagnosticsBanner ? "checkmark" : "doc.on.doc",
                tone: copiedDiagnosticsBanner ? .emerald : .neutral,
                compact: true
            ) {
                copyAdapterHealthDiagnostics(items)
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.28), lineWidth: 1)
                )
        )
    }

    private func agentHookDriftBanner(_ sources: [AgentSourceStatus]) -> some View {
        let names = sources
            .map { metadata(for: $0).title }
            .joined(separator: "、")
        let isRestoring = sources.contains { store.inFlightSourceIds.contains($0.id) }

        return HStack(alignment: .center, spacing: 10) {
            Image(systemName: "arrow.counterclockwise.circle.fill")
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(PulsePalette.amber)

            Text("\(names) 的 Vigil Hook 被外部配置变更移除，可无损恢复。")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 6) {
                VigilActionButton(
                    title: isRestoring
                        ? "恢复中…"
                        : (sources.count == 1 ? "恢复 Hook" : "全部恢复（\(sources.count)）"),
                    icon: "arrow.counterclockwise",
                    tone: .accent,
                    compact: true
                ) {
                    for source in sources where !store.inFlightSourceIds.contains(source.id) {
                        store.toggleAgentSourceHook(sourceId: source.id, install: true)
                    }
                }
                .monospacedDigit()
                .disabled(isRestoring)
                .opacity(isRestoring ? 0.6 : 1.0)

                VigilGhostLinkButton(title: "忽略", icon: nil) {
                    for source in sources where !store.inFlightSourceIds.contains(source.id) {
                        store.dismissAgentSourceHookDrift(sourceId: source.id)
                    }
                }
                .disabled(isRestoring)
                .opacity(isRestoring ? 0.5 : 1.0)
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.28), lineWidth: 1)
                )
        )
    }

    private func fleetSummaryBar(
        sources: [AgentSourceStatus],
        usageBySourceId: [String: ResolvedAgentUsage]
    ) -> some View {
        let resolvedPairs = sources.map { source in
            (source, usageBySourceId[source.id] ?? ResolvedAgentUsage(
                trackedSessions: 0,
                totalTurns: 0,
                totalActions: 0,
                totalTokens: 0,
                outputTokens: 0,
                lastActivityAt: nil,
                latestModel: nil
            ))
        }
        let readyCount = sources.filter { $0.detectedOnDisk || $0.activeSessionCount > 0 }.count
        let activeTotal = sources.reduce(0) { $0 + $1.activeSessionCount }
        let totalFleetTokens = resolvedPairs.reduce(0) { $0 + $1.1.totalTokens }
        let totalTurns = resolvedPairs.reduce(0) { $0 + $1.1.totalTurns }
        let totalActions = resolvedPairs.reduce(0) { $0 + $1.1.totalActions }
        let supportedHooks = sources.filter(\.hookSupported).count
        let installedHooks = sources.filter { $0.hookSupported && $0.hookInstalled }.count
        let missingHooks = PulseStore.missingHookAgentSources(in: sources)
        let barShape = RoundedRectangle(cornerRadius: 12, style: .continuous)

        return HStack(alignment: .center, spacing: 16) {
            // 左区：标题 + 大号等宽总 Token + 4pt 品牌占比分布条
            VStack(alignment: .leading, spacing: 4) {
                Text("各工具近期用量")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.subsectionTitle)
                    .lineLimit(1)

                if totalFleetTokens > 0 {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(formattedTokenCount(totalFleetTokens))
                            .font(VigilSettingsTypography.kpi)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.cardTitle)
                            .lineLimit(1)
                        Text("tokens")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }
                } else {
                    Text("待观测")
                        .font(VigilSettingsTypography.kpi)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }

                fleetProportionBar(pairs: resolvedPairs, totalTokens: totalFleetTokens, barHeight: 4)
                    .padding(.top, 4)
            }
            .frame(minWidth: 168, maxWidth: 212, alignment: .leading)

            Rectangle()
                .fill(Color.white.opacity(0.07))
                .frame(width: 1, height: 48)

            // 右区：横向 3 组清晰指标（运行中 N / 已就绪 X/Y / Hook A/B）+ 累计轮次
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 0) {
                    fleetSummaryMetric(
                        value: "\(activeTotal)",
                        label: "运行中",
                        valueColor: activeTotal > 0 ? PulsePalette.emerald : VigilSettingsTheme.rowDescription
                    )

                    Rectangle()
                        .fill(Color.white.opacity(0.06))
                        .frame(width: 1, height: 24)

                    fleetSummaryMetric(
                        value: "\(readyCount)/\(sources.count)",
                        label: "已就绪",
                        valueColor: VigilSettingsTheme.bodyEmphasis
                    )

                    Rectangle()
                        .fill(Color.white.opacity(0.06))
                        .frame(width: 1, height: 24)

                    fleetSummaryMetric(
                        value: "\(installedHooks)/\(supportedHooks)",
                        label: "Hook",
                        valueColor: (installedHooks == supportedHooks && supportedHooks > 0)
                            ? PulsePalette.emerald
                            : VigilSettingsTheme.bodyEmphasis
                    )
                }

                HStack(alignment: .center, spacing: 6) {
                    Text("累计 \(totalTurns) 轮")
                        .font(VigilSettingsTypography.codeMedium)
                        .monospacedDigit()
                        .foregroundStyle(Color.white.opacity(0.62))
                        .lineLimit(1)
                    if totalActions > 0 {
                        Text("· \(totalActions) 次动作")
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    if !missingHooks.isEmpty {
                        Button {
                            store.installMissingAgentHooks()
                        } label: {
                            HStack(alignment: .center, spacing: 4) {
                                Image(systemName: store.isBatchHookInstallInFlight ? "arrow.triangle.2.circlepath" : "link.badge.plus")
                                    .font(VigilSettingsTypography.captionStrong)
                                Text(store.isBatchHookInstallInFlight ? "安装中…" : "一键安装 Hook（\(missingHooks.count)）")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .monospacedDigit()
                                    .lineLimit(1)
                            }
                            .foregroundStyle(store.isBatchHookInstallInFlight ? Color.white.opacity(0.65) : PulsePalette.sky)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .fill(PulsePalette.sky.opacity(store.isBatchHookInstallInFlight ? 0.08 : 0.14))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .stroke(PulsePalette.sky.opacity(0.28), lineWidth: 1)
                                    )
                            )
                            .fixedSize(horizontal: true, vertical: false)
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .disabled(store.isBatchHookInstallInFlight)
                    } else if supportedHooks > 0 && installedHooks == supportedHooks {
                        Text("Hook 已全部安装")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(PulsePalette.emerald.opacity(0.84))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, minHeight: 76, alignment: .leading)
        .background(barShape.fill(VigilSettingsTheme.groupBackground))
        .overlay(barShape.stroke(VigilSettingsTheme.groupBorder, lineWidth: 1))
    }

    private func fleetSummaryMetric(
        value: String,
        label: String,
        valueColor: Color
    ) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value)
                .font(VigilSettingsTypography.kpiCompact)
                .monospacedDigit()
                .foregroundStyle(valueColor)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
            Text(label)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 8)
    }

    @ViewBuilder
    private func fleetProportionBar(
        pairs: [(AgentSourceStatus, ResolvedAgentUsage)],
        totalTokens: Int,
        barHeight: CGFloat = 5
    ) -> some View {
        let nonZero = pairs.filter { $0.1.totalTokens > 0 }
        if totalTokens > 0, !nonZero.isEmpty {
            let segments: [(color: Color, weight: Double)] = nonZero.map { item in
                (
                    AgentBrand.accentColor(for: item.0.id).opacity(0.92),
                    max(Double(item.1.totalTokens), Double(totalTokens) * 0.03)
                )
            }
            let weightSum = max(1.0, segments.reduce(0.0) { $0 + $1.weight })

            Canvas { context, size in
                guard size.width > 0, size.height > 0 else { return }
                let outerPath = Path(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: size.height / 2)
                context.clip(to: outerPath)

                let gap: CGFloat = 1.5
                let totalGap = CGFloat(max(0, segments.count - 1)) * gap
                let usableWidth = max(0, size.width - totalGap)
                var cursorX: CGFloat = 0

                for seg in segments {
                    let segWidth = max(2, usableWidth * CGFloat(seg.weight / weightSum))
                    let rect = CGRect(x: cursorX, y: 0, width: segWidth, height: size.height)
                    context.fill(Path(roundedRect: rect, cornerRadius: 2), with: .color(seg.color))
                    cursorX += segWidth + gap
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: barHeight)
        } else {
            Capsule(style: .continuous)
                .fill(Color.white.opacity(0.08))
                .frame(height: barHeight)
        }
    }

    private func feedbackLine(
        feedback: SourceControlResult,
        message: String,
        lineLimit: Int
    ) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: feedback.ok ? "checkmark.circle" : "exclamationmark.triangle")
                .font(VigilSettingsTypography.captionMedium)
                .padding(.top, 1)
            Text(message)
                .font(VigilSettingsTypography.caption)
                .lineLimit(lineLimit)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: lineLimit > 1)
        }
        .foregroundStyle(feedback.ok ? PulsePalette.emerald.opacity(0.92) : PulsePalette.warn.opacity(0.94))
        .help(message)
    }
}

// MARK: - 上下文容量与自动整理策略设置区块

struct ContextPolicySectionView: View {
    let store: PulseStore
    var navigation: SettingsNavigationModel? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expandedAgentIds: Set<String> = []
    @State private var isKeepaliveAdvancedExpanded = false

    private var snapshot: ContextPolicySnapshot? {
        store.contextPolicy
    }

    private var controllableAgents: [AgentContextPolicyView] {
        (snapshot?.agents ?? []).filter { $0.capabilityTier != .observeOnly }
    }

    private var keepaliveAdvancedSummary: String {
        var parts = ["上限 \(store.cacheKeepaliveMaxPings) 次 (~\(store.cacheKeepaliveMaxPings * 5)m)"]
        if store.cacheKeepalivePauseOnBattery {
            parts.append("电池暂停")
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VigilSettingsSection("上下文容量与缓存保活") {
            if let feedback = Self.trimmedNonEmpty(store.contextPolicyFeedbackMessage) {
                feedbackRow(feedback, isError: store.contextPolicyFeedbackIsError)
                VigilSettingsDivider()
            }

            if let snapshot {
                let agents = controllableAgents
                if agents.isEmpty {
                    emptyAgentsRow
                } else {
                    ForEach(Array(agents.enumerated()), id: \.element.id) { index, agent in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        collapsibleAgentPolicyItem(agent)
                    }
                }

                VigilSettingsDivider()
                observeOnlyFooterRow(sourceIds: snapshot.observeOnlySourceIds)
            } else {
                unloadedStatusRow
                VigilSettingsDivider()
                observeOnlyFooterRow(sourceIds: [])
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "长对话缓存自动保活",
                description: "闲置变冷前自动续温（默认仅低读费率模型；Pi 原生无感 / Antigravity Sidecar）"
            ) {
                HStack(spacing: 12) {
                    if let navigation {
                        VigilGhostLinkButton(title: "查看保活与整理审计 ›", icon: nil, tint: PulsePalette.sky) {
                            navigation.openAuditCenter(subtab: .hygieneAudit)
                        }
                    }

                    VigilAnimatedToggle(
                        isOn: store.cacheKeepaliveEnabled,
                        accessibilityTitle: "长对话缓存自动保活"
                    ) { enabled in
                        store.setCacheKeepaliveEnabled(enabled)
                    }
                }
            }

            if store.cacheKeepaliveEnabled {
                VigilSettingsDivider()

                VigilDisclosureRow(
                    title: "高级保活参数",
                    summary: keepaliveAdvancedSummary,
                    isExpanded: $isKeepaliveAdvancedExpanded
                ) {
                    VigilSettingsRow(
                        title: "单次空闲保活上限",
                        description: "连续空闲续温达到上限后自动停止，避免无限保活"
                    ) {
                        VigilSegmentedPicker(
                            options: [2, 3, 4],
                            selection: store.cacheKeepaliveMaxPings,
                            titleForOption: { "\($0) 次 (~\($0 * 5)m)" },
                            expands: false
                        ) { maxPings in
                            store.setCacheKeepaliveMaxPings(maxPings)
                        }
                        .accessibilityLabel("单次空闲保活上限")
                    }

                    VigilSettingsDivider()

                    VigilSettingsRow(
                        title: "使用电池时暂停保活",
                        description: "使用电池供电时自动暂停续温，减少额外耗电"
                    ) {
                        VigilAnimatedToggle(
                            isOn: store.cacheKeepalivePauseOnBattery,
                            accessibilityTitle: "使用电池时暂停保活"
                        ) { enabled in
                            store.setCacheKeepalivePauseOnBattery(enabled)
                        }
                    }
                }
            }

            CacheKeepaliveSidecarRow(store: store)

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "冷缓存开新会话提醒",
                description: "仅在长对话闲置超时导致缓存过期后，在卡片内温和提示"
            ) {
                VigilAnimatedToggle(
                    isOn: store.coldCacheAlertEnabled,
                    accessibilityTitle: "冷缓存开新会话提醒"
                ) { enabled in
                    store.setColdCacheAlertEnabled(enabled)
                }
            }
        }
        .onAppear {
            if store.contextPolicy == nil && store.isConnected && !store.isContextPolicyLoading {
                store.refreshContextPolicy()
            }
        }
    }

    @ViewBuilder
    private func collapsibleAgentPolicyItem(_ agent: AgentContextPolicyView) -> some View {
        let isExpanded = expandedAgentIds.contains(agent.id)
        let displayTitle = Self.trimmedNonEmpty(agent.displayName) ?? Self.displayAgentName(for: agent.sourceId)
        let presetTitle = agent.selectedPreset.displayTitle
        let thresholdBadge = Self.resolvedThresholdBadgeText(for: agent)
        let pillSummary: String = {
            if let ratio = agent.effectiveAutoCompactRatio ?? agent.headlessAutoCompactRatio, ratio.isFinite {
                let pct = Int((max(0, min(1, ratio)) * 100.0).rounded())
                return "\(displayTitle) · \(presetTitle) (\(pct)%)"
            }
            return "\(displayTitle) · \(presetTitle)"
        }()

        VStack(alignment: .leading, spacing: 0) {
            Button {
                if isExpanded {
                    expandedAgentIds.remove(agent.id)
                } else {
                    expandedAgentIds.insert(agent.id)
                }
            } label: {
                HStack(alignment: .center, spacing: 10) {
                    AgentLogoView(agentType: agent.sourceId, isProcessing: false, size: 18)

                    Text("自动整理上下文 · \(displayTitle)")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Spacer(minLength: 8)

                    VigilSoftTag(
                        title: pillSummary,
                        tint: agent.selectedPreset == .nativeDefault ? VigilSettingsTheme.metaText : PulsePalette.sky,
                        fillOpacity: 0.12
                    )

                    if let thresholdBadge {
                        Text(thresholdBadge)
                            .font(VigilSettingsTypography.code)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }

                    HStack(spacing: 3) {
                        Text(isExpanded ? "收起" : "调整阈值")
                            .font(VigilSettingsTypography.captionMedium)
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(VigilSettingsTypography.captionMedium)
                    }
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 11)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if isExpanded {
                VigilSettingsDivider()
                Group {
                    if agent.capabilityTier == .runtimeControllable {
                        dualSurfaceAgentPolicyRow(agent)
                    } else {
                        agentPolicyRow(agent)
                    }
                }
                .background(VigilSettingsTheme.insetSurface)
            }
        }
    }

    /// 运行时可按执行面分控的工具（如 Pi）：将「后台工单」与「本地终端」清晰归属在同一工具卡内，
    /// 调哪个场景就动哪根刻度条，避免顶层出现“只影响单个工具的假总控”。
    private func dualSurfaceAgentPolicyRow(_ agent: AgentContextPolicyView) -> some View {
        let isHeadlessBusy = store.inFlightContextPolicyKeys.contains("headless_default")
        let isLocalBusy = store.inFlightContextPolicyKeys.contains(agent.sourceId)
        let displayTitle = Self.trimmedNonEmpty(agent.displayName) ?? Self.displayAgentName(for: agent.sourceId)
        let ceilingTokens = Self.displayCeilingTokens(for: agent)
        let modelLabel = Self.trimmedNonEmpty(agent.modelLabel)
        let limitExplanation = Self.trimmedNonEmpty(agent.limitExplanation)
            ?? "支持将后台无头工单与本地终端分开设置；后台工单仅在回合结束后整理，不打断执行。"

        let headlessPreset = agent.headlessPreset ?? snapshot?.headlessDefaultPreset ?? .balanced
        let headlessManaged = headlessPreset != .nativeDefault
        let headlessBadge = Self.formatThresholdBadge(
            prefix: "整理线",
            tokens: agent.headlessAutoCompactTokens,
            ratio: agent.headlessAutoCompactRatio
        )
        let headlessNote: String = {
            if !headlessManaged {
                if let tokens = agent.headlessAutoCompactTokens, tokens > 0 {
                    return "跟随 \(displayTitle) 原生上限（约 \(WaveTelemetryFormatter.compactWindowTokenCount(tokens))）"
                }
                return "跟随 \(displayTitle) 原生上限"
            }
            if let tokens = agent.headlessAutoCompactTokens, tokens > 0 {
                return "满 \(WaveTelemetryFormatter.compactWindowTokenCount(tokens)) 在回合结束后自动整理，不打断执行"
            }
            return "回合结束后自动整理，不打断执行"
        }()

        let localManaged = agent.selectedPreset != .nativeDefault
        let localStatusText = Self.resolvedStatusText(for: agent)
        let localBadge = Self.formatThresholdBadge(
            prefix: "整理线",
            tokens: agent.effectiveAutoCompactTokens ?? agent.nativeAutoCompactTokens,
            ratio: agent.effectiveAutoCompactRatio
        )

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 7) {
                AgentLogoView(agentType: agent.sourceId, isProcessing: false, size: 18)

                Text(displayTitle)
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)

                if let ceilingTokens, ceilingTokens > 0 {
                    VigilSoftTag(
                        title: "可用上限 \(WaveTelemetryFormatter.compactWindowTokenCount(ceilingTokens))",
                        tint: PulsePalette.sky,
                        fillOpacity: 0.12
                    )
                }

                if let modelLabel {
                    Text(modelLabel)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                VigilSettingsInfoTipButton(text: limitExplanation, compact: true)

                if !agent.installed {
                    VigilSoftTag(
                        title: "未安装",
                        tint: VigilSettingsTheme.metaText,
                        fillOpacity: 0.08
                    )
                }

                Spacer(minLength: 8)

                if agent.canResetToBackup {
                    VigilGhostLinkButton(
                        title: "恢复默认",
                        icon: "arrow.uturn.backward"
                    ) {
                        store.resetAgentContextPolicy(sourceId: agent.sourceId)
                    }
                    .disabled(isLocalBusy)
                    .opacity(isLocalBusy ? 0.55 : 1.0)
                    .help("恢复接管前的原始配置文件")
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                surfaceSubRow(
                    scopeTitle: "后台工单",
                    scopeTint: PulsePalette.sky,
                    note: headlessNote,
                    badge: headlessBadge,
                    ratio: agent.headlessAutoCompactRatio,
                    isManaged: headlessManaged,
                    selection: headlessPreset,
                    previews: agent.presetPreviews,
                    isBusy: isHeadlessBusy
                ) { nextPreset in
                    store.updateHeadlessDefaultContextPreset(nextPreset)
                }

                Rectangle()
                    .fill(Color.white.opacity(0.06))
                    .frame(height: 1)

                surfaceSubRow(
                    scopeTitle: "本地终端",
                    scopeTint: VigilSettingsTheme.metaText,
                    note: localStatusText,
                    badge: localBadge,
                    ratio: agent.effectiveAutoCompactRatio,
                    isManaged: localManaged,
                    selection: agent.selectedPreset,
                    previews: agent.presetPreviews,
                    isBusy: isLocalBusy
                ) { nextPreset in
                    store.updateAgentContextPreset(sourceId: agent.sourceId, preset: nextPreset)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(Color.white.opacity(0.025))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .stroke(Color.white.opacity(0.06), lineWidth: 1)
                    )
            )

            syncNoticeBanner(for: agent, isRowBusy: isLocalBusy)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func surfaceSubRow(
        scopeTitle: String,
        scopeTint: Color,
        note: String,
        badge: String?,
        ratio: Double?,
        isManaged: Bool,
        selection: ContextCompactPresetId,
        previews: [ContextPolicyPresetPreview],
        isBusy: Bool,
        onSelect: @escaping (ContextCompactPresetId) -> Void
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 10) {
                HStack(alignment: .center, spacing: 6) {
                    VigilSoftTag(
                        title: scopeTitle,
                        tint: isManaged ? scopeTint : VigilSettingsTheme.metaText,
                        fillOpacity: isManaged ? 0.14 : 0.08
                    )

                    Text(note)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                ContextPolicyPresetSegmentedControl(
                    selection: selection,
                    previews: previews,
                    isBusy: isBusy,
                    reduceMotion: reduceMotion,
                    onSelect: onSelect
                )
                .layoutPriority(1)
            }

            HStack(alignment: .center, spacing: 10) {
                ContextPolicyThresholdBar(
                    ratio: ratio,
                    isManaged: isManaged
                )

                if let badge {
                    Text(badge)
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(isManaged ? PulsePalette.sky.opacity(0.92) : VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .layoutPriority(1)
                }
            }
        }
    }

    private func agentPolicyRow(_ agent: AgentContextPolicyView) -> some View {
        let isRowBusy = store.inFlightContextPolicyKeys.contains(agent.sourceId)
        let displayTitle = Self.trimmedNonEmpty(agent.displayName) ?? Self.displayAgentName(for: agent.sourceId)
        let ceilingTokens = Self.displayCeilingTokens(for: agent)
        let modelLabel = Self.trimmedNonEmpty(agent.modelLabel)
        let limitExplanation = Self.trimmedNonEmpty(agent.limitExplanation)
        let statusText = Self.resolvedStatusText(for: agent)
        let thresholdBadge = Self.resolvedThresholdBadgeText(for: agent)
        let displayRatio = agent.effectiveAutoCompactRatio ?? agent.headlessAutoCompactRatio
        let isManagedActive = agent.selectedPreset != .nativeDefault || agent.headlessPreset != nil

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 12) {
                HStack(alignment: .center, spacing: 7) {
                    AgentLogoView(agentType: agent.sourceId, isProcessing: false, size: 18)

                    Text(displayTitle)
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    if let ceilingTokens, ceilingTokens > 0 {
                        VigilSoftTag(
                            title: "可用上限 \(WaveTelemetryFormatter.compactWindowTokenCount(ceilingTokens))",
                            tint: PulsePalette.sky,
                            fillOpacity: 0.12
                        )
                    }

                    if let modelLabel {
                        Text(modelLabel)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }

                    if let limitExplanation {
                        VigilSettingsInfoTipButton(text: limitExplanation, compact: true)
                    }

                    if !agent.installed {
                        VigilSoftTag(
                            title: "未安装",
                            tint: VigilSettingsTheme.metaText,
                            fillOpacity: 0.08
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                ContextPolicyPresetSegmentedControl(
                    selection: agent.selectedPreset,
                    previews: agent.presetPreviews,
                    isBusy: isRowBusy,
                    reduceMotion: reduceMotion
                ) { nextPreset in
                    store.updateAgentContextPreset(sourceId: agent.sourceId, preset: nextPreset)
                }
                .layoutPriority(1)
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 8) {
                    Text(statusText)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    if let thresholdBadge {
                        Text(thresholdBadge)
                            .font(VigilSettingsTypography.code)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }

                    if agent.canResetToBackup {
                        VigilGhostLinkButton(
                            title: "恢复默认",
                            icon: "arrow.uturn.backward"
                        ) {
                            store.resetAgentContextPolicy(sourceId: agent.sourceId)
                        }
                        .disabled(isRowBusy)
                        .opacity(isRowBusy ? 0.55 : 1.0)
                        .help("恢复接管前的原始配置文件")
                    }
                }

                ContextPolicyThresholdBar(
                    ratio: displayRatio,
                    isManaged: isManagedActive
                )
            }

            syncNoticeBanner(for: agent, isRowBusy: isRowBusy)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    @ViewBuilder
    private func syncNoticeBanner(for agent: AgentContextPolicyView, isRowBusy: Bool) -> some View {
        switch agent.syncStatus {
        case .conflictPreexisting, .driftedExternalEdit:
            let externalSummary = Self.trimmedNonEmpty(agent.externalValueSummary) ?? "检测到外部配置修改"
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(PulsePalette.amber)

                Text("外部已改：\(externalSummary)")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    VigilActionButton(
                        title: isRowBusy ? "同步中…" : "重新对齐",
                        icon: "arrow.triangle.2.circlepath",
                        tone: .accent,
                        compact: true
                    ) {
                        store.updateAgentContextPreset(
                            sourceId: agent.sourceId,
                            preset: agent.selectedPreset,
                            forceTakeover: true
                        )
                    }
                    .disabled(isRowBusy)
                    .opacity(isRowBusy ? 0.6 : 1.0)

                    VigilGhostLinkButton(title: "保留外部值", icon: nil) {
                        store.adoptExternalAgentContextPolicy(sourceId: agent.sourceId)
                    }
                    .disabled(isRowBusy)
                    .opacity(isRowBusy ? 0.5 : 1.0)
                }
                .layoutPriority(1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(PulsePalette.amber.opacity(0.08))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .stroke(PulsePalette.amber.opacity(0.28), lineWidth: 1)
                    )
            )

        case .envOverridden:
            let envDetail = Self.trimmedNonEmpty(agent.externalValueSummary) ?? "外部环境变量已设置"
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: "terminal.fill")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(PulsePalette.amber)
                Text("环境变量优先级更高（\(envDetail)），界面档位暂不覆盖运行时行为。")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(PulsePalette.amber.opacity(0.06))
            )

        case .error:
            let errText = Self.trimmedNonEmpty(agent.statusNote) ?? "配置写入失败，请检查文件权限后重试。"
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(PulsePalette.coral)
                Text(errText)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(PulsePalette.coral.opacity(0.92))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(PulsePalette.coral.opacity(0.08))
            )

        case .pendingApply:
            Text("正在等待下次回合或写入配置生效…")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)

        case .nativeDefault, .synced, .observeOnly:
            EmptyView()
        }
    }

    private var emptyAgentsRow: some View {
        Text("暂无可托管上下文整理的工具。")
            .font(VigilSettingsTypography.caption)
            .foregroundStyle(VigilSettingsTheme.metaText)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
    }

    private var unloadedStatusRow: some View {
        HStack(spacing: 10) {
            if store.isContextPolicyLoading {
                ProgressView()
                    .controlSize(.small)
                Text("正在读取各工具上下文容量与整理配置…")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
            } else if !store.isConnected {
                Text("尚未连接后台服务，连接后自动同步各工具容量上限与整理线。")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
            } else {
                Text("等待读取各工具容量与整理配置")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                Spacer(minLength: 8)
                VigilActionButton(title: "刷新", icon: "arrow.clockwise", tone: .neutral, compact: true) {
                    store.refreshContextPolicy()
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func feedbackRow(_ message: String, isError: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .font(VigilSettingsTypography.captionStrong)
            Text(message)
                .font(VigilSettingsTypography.caption)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .foregroundStyle(isError ? PulsePalette.amber : PulsePalette.emerald)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func observeOnlyFooterRow(sourceIds: [String]) -> some View {
        Text(Self.observeOnlyFooterText(sourceIds: sourceIds))
            .font(VigilSettingsTypography.caption)
            .foregroundStyle(VigilSettingsTheme.metaText)
            .lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
    }

    // MARK: - Pure Formatting Helpers (Zero Threshold Logic)

    static func trimmedNonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    static func displayAgentName(for sourceId: String) -> String {
        switch sourceId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "antigravity": return "Antigravity"
        case "workbuddy": return "WorkBuddy"
        case "copilot": return "Copilot"
        case "claude-code", "claude": return "Claude Code"
        case "codex": return "Codex"
        case "pi": return "Pi"
        case "dsh": return "DeepSeek Harness"
        default: return AgentBrand.displayName(for: sourceId)
        }
    }

    static func displayCeilingTokens(for agent: AgentContextPolicyView) -> Int? {
        let candidates = [agent.configuredCeiling, agent.harnessEffectiveWindow, agent.modelPhysicalWindow]
        for candidate in candidates {
            if let value = candidate, value > 0 {
                return value
            }
        }
        return nil
    }

    static func resolvedStatusText(for agent: AgentContextPolicyView) -> String {
        if let note = trimmedNonEmpty(agent.statusNote) {
            return note
        }
        if let match = agent.presetPreviews.first(where: { $0.preset == agent.selectedPreset }),
           let summary = trimmedNonEmpty(match.summary) {
            return summary
        }
        return agent.selectedPreset.displayTitle
    }

    static func formatThresholdBadge(prefix: String, tokens: Int?, ratio: Double?) -> String? {
        guard let tokens, tokens > 0 else { return nil }
        let tokenLabel = WaveTelemetryFormatter.compactWindowTokenCount(tokens)
        if let ratio, ratio.isFinite {
            let pct = Int((max(0, min(1, ratio)) * 100.0).rounded())
            return "\(prefix) \(tokenLabel)（\(pct)%）"
        }
        return "\(prefix) \(tokenLabel)"
    }

    static func resolvedThresholdBadgeText(for agent: AgentContextPolicyView) -> String? {
        if let badge = formatThresholdBadge(
            prefix: "整理线",
            tokens: agent.effectiveAutoCompactTokens,
            ratio: agent.effectiveAutoCompactRatio
        ) {
            return badge
        }
        return formatThresholdBadge(
            prefix: "后台整理",
            tokens: agent.headlessAutoCompactTokens,
            ratio: agent.headlessAutoCompactRatio
        )
    }

    static func observeOnlyFooterText(sourceIds: [String]) -> String {
        let normalized = sourceIds
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let resolvedIds = normalized.isEmpty ? ["antigravity", "workbuddy", "copilot"] : normalized
        var seen = Set<String>()
        var names: [String] = []
        for id in resolvedIds {
            let name = displayAgentName(for: id)
            if seen.insert(name).inserted {
                names.append(name)
            }
        }
        let joined = names.joined(separator: " · ")
        return "\(joined) 暂未开放外部自动整理接口；Vigil 会在对话过载且回合结束后温和提醒压缩或换窗。"
    }
}

private struct ContextPolicyPresetSegmentedControl: View {
    let selection: ContextCompactPresetId
    let previews: [ContextPolicyPresetPreview]
    let isBusy: Bool
    let reduceMotion: Bool
    let onSelect: (ContextCompactPresetId) -> Void

    @State private var hoveredPreset: ContextCompactPresetId?

    private func preview(for preset: ContextCompactPresetId) -> ContextPolicyPresetPreview? {
        previews.first(where: { $0.preset == preset })
    }

    @ViewBuilder
    private func presetButton(for preset: ContextCompactPresetId) -> some View {
        let isSelected = preset == selection
        let isHovered = hoveredPreset == preset
        let matchedPreview = preview(for: preset)
        let label = matchedPreview?.label ?? preset.displayTitle
        let tooltipText = matchedPreview?.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let foregroundOpacity: Double = isSelected ? 0.96 : (isHovered && !isBusy ? 0.86 : 0.62)
        let fillOpacity: Double = isSelected ? 0.14 : (isHovered && !isBusy ? 0.05 : 0.0)
        let borderOpacity: Double = isSelected ? 0.22 : 0.0
        let shape = RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)

        Button {
            guard !isBusy, preset != selection else { return }
            onSelect(preset)
        } label: {
            Text(label)
                .font(isSelected ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.captionMedium)
                .foregroundStyle(Color.white.opacity(foregroundOpacity))
                .lineLimit(1)
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                    shape
                        .fill(Color.white.opacity(fillOpacity))
                        .overlay(shape.stroke(Color.white.opacity(borderOpacity), lineWidth: 1))
                )
                .contentShape(shape)
                .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: isSelected)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .disabled(isBusy)
        .onHover { hovering in
            let next: ContextCompactPresetId? = hovering ? preset : (hoveredPreset == preset ? nil : hoveredPreset)
            if hoveredPreset != next {
                hoveredPreset = next
            }
        }
        .help(tooltipText?.isEmpty == false ? tooltipText! : label)
        .accessibilityValue(isSelected ? "已选中" : "")
    }

    var body: some View {
        HStack(spacing: 2) {
            ForEach(ContextCompactPresetId.allCases) { preset in
                presetButton(for: preset)
            }
        }
        .padding(2)
        .opacity(isBusy ? 0.65 : 1.0)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(Color.black.opacity(0.30))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
        )
    }
}

private struct ContextPolicyThresholdBar: View {
    let ratio: Double?
    let isManaged: Bool

    var body: some View {
        let clampedRatio: Double? = {
            guard let ratio, ratio.isFinite else { return nil }
            return max(0, min(1, ratio))
        }()

        Canvas { context, size in
            guard size.width > 0, size.height > 0 else { return }
            let radius = size.height / 2
            let trackRect = CGRect(origin: .zero, size: size)
            context.fill(
                Path(roundedRect: trackRect, cornerRadius: radius),
                with: .color(Color.white.opacity(0.07))
            )

            if let clampedRatio {
                let fillWidth = max(4, size.width * CGFloat(clampedRatio))
                let fillRect = CGRect(x: 0, y: 0, width: min(size.width, fillWidth), height: size.height)
                context.fill(
                    Path(roundedRect: fillRect, cornerRadius: radius),
                    with: .color(isManaged ? PulsePalette.sky.opacity(0.58) : Color.white.opacity(0.24))
                )

                let markerX = min(max(2, fillWidth - 1.5), max(2, size.width - 3))
                let markerRect = CGRect(x: markerX, y: 0, width: 2.5, height: size.height)
                context.fill(
                    Path(roundedRect: markerRect, cornerRadius: 1),
                    with: .color(isManaged ? PulsePalette.sky : Color.white.opacity(0.70))
                )
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 6)
    }
}

// MARK: - 无头自动整理记录（Auto Compact Audit）

private enum AutoCompactAuditFilter: String, CaseIterable, Hashable {
    case all
    case succeeded
    case failureOrTimeout
    case skipped

    var title: String {
        switch self {
        case .all: return "全部"
        case .succeeded: return "成功"
        case .failureOrTimeout: return "失败·超时"
        case .skipped: return "跳过"
        }
    }

    func matches(_ record: AutoCompactAuditRecord) -> Bool {
        switch self {
        case .all:
            return true
        case .succeeded:
            return record.outcome == .succeeded
        case .failureOrTimeout:
            return record.outcome.isFailureOrTimeout
        case .skipped:
            return record.outcome == .skipped
        }
    }
}

struct AutoCompactAuditSubsection: View {
    let store: PulseStore

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = false
    @State private var isChevronHovered = false
    @State private var selectedFilter: AutoCompactAuditFilter = .all
    @State private var isConfirmingClear = false
    @State private var confirmResetTask: Task<Void, Never>?

    private static let windowOptions: [Int] = [7, 14, 30]
    private static let maxDisplayedRecords = 20

    private var snapshot: AutoCompactAuditSnapshot? {
        store.autoCompactAudit
    }

    private var activeWindowDays: Int {
        if let days = snapshot?.windowDays, days > 0 {
            return days
        }
        return store.autoCompactAuditWindowDays > 0 ? store.autoCompactAuditWindowDays : 14
    }

    private var summary: AutoCompactAuditSummary {
        snapshot?.summary ?? .empty(windowDays: activeWindowDays)
    }

    private var allRecords: [AutoCompactAuditRecord] {
        snapshot?.records ?? []
    }

    private var filteredRecords: [AutoCompactAuditRecord] {
        allRecords.filter { selectedFilter.matches($0) }
    }

    private var displayedRecords: [AutoCompactAuditRecord] {
        Array(filteredRecords.prefix(Self.maxDisplayedRecords))
    }

    private var hasAnyData: Bool {
        !allRecords.isEmpty || summary.totalTriggered > 0 || summary.skippedCount > 0
    }

    private var summaryDescription: String {
        Self.summaryLine(
            for: snapshot,
            fallbackWindowDays: store.autoCompactAuditWindowDays,
            isLoading: store.isAutoCompactAuditLoading
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            headerRow

            VigilCollapsibleSubRow(isVisible: isExpanded) {
                expandedContent
            }
        }
        .onDisappear {
            resetClearConfirmation()
        }
    }

    private var headerRow: some View {
        VigilSettingsRow(
            title: "无头自动整理记录",
            description: summaryDescription
        ) {
            HStack(spacing: 8) {
                if summary.circuitBrokenCount > 0 {
                    VigilSoftTag(
                        title: "熔断 \(summary.circuitBrokenCount) 次",
                        tint: PulsePalette.amber,
                        fillOpacity: 0.14
                    )
                }

                Text(summary.totalTriggered > 0 ? "\(summary.totalTriggered) 次" : "暂无")
                    .font(VigilSettingsTypography.captionMedium)
                    .monospacedDigit()
                    .foregroundStyle(
                        summary.totalTriggered > 0
                            ? PulsePalette.emerald
                            : VigilSettingsTheme.metaText
                    )
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        Capsule(style: .continuous)
                            .fill(
                                summary.totalTriggered > 0
                                    ? PulsePalette.emerald.opacity(0.14)
                                    : Color.white.opacity(0.06)
                            )
                    )

                Button {
                    let willExpand = !isExpanded
                    withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                        isExpanded = willExpand
                        if !willExpand {
                            resetClearConfirmation()
                        }
                    }
                    if willExpand && store.autoCompactAudit == nil {
                        store.refreshAutoCompactAudit()
                    }
                } label: {
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(
                            isExpanded
                                ? Color.white.opacity(isChevronHovered ? 0.90 : 0.66)
                                : Color.white.opacity(isChevronHovered ? 0.96 : 0.78)
                        )
                        .frame(width: 24, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(
                                    Color.white.opacity(
                                        isExpanded
                                            ? (isChevronHovered ? 0.08 : 0.04)
                                            : (isChevronHovered ? 0.12 : 0.065)
                                    )
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(
                                            Color.white.opacity(
                                                isExpanded
                                                    ? (isChevronHovered ? 0.15 : 0.07)
                                                    : (isChevronHovered ? 0.20 : 0.10)
                                            ),
                                            lineWidth: 1
                                        )
                                )
                        )
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { isChevronHovered = $0 }
                .accessibilityLabel(isExpanded ? "收起无头自动整理记录" : "展开无头自动整理记录")
            }
        }
    }

    private var expandedContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            toolbarRow
            kpiRow
            filterPillsRow
            recordsBody
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var toolbarRow: some View {
        HStack(alignment: .center, spacing: 8) {
            VigilSegmentedPicker(
                options: Self.windowOptions,
                selection: store.autoCompactAuditWindowDays,
                titleForOption: { "\($0) 天" },
                expands: false
            ) { days in
                guard days != store.autoCompactAuditWindowDays else { return }
                store.refreshAutoCompactAudit(windowDays: days)
            }
            .accessibilityLabel("无头自动整理记录时间窗")

            Spacer(minLength: 8)

            VigilActionButton(
                title: store.isAutoCompactAuditLoading ? "读取中…" : "刷新",
                icon: "arrow.clockwise",
                tone: .neutral,
                compact: true
            ) {
                store.refreshAutoCompactAudit()
            }
            .disabled(store.isAutoCompactAuditLoading)
            .opacity(store.isAutoCompactAuditLoading ? 0.6 : 1.0)
            .focusable(false)
            .focusEffectDisabled()

            if hasAnyData {
                Button {
                    if isConfirmingClear {
                        resetClearConfirmation()
                        withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                            selectedFilter = .all
                        }
                        store.clearAutoCompactAudit()
                    } else {
                        armClearConfirmation()
                    }
                } label: {
                    Text(isConfirmingClear ? "确认清空" : "清空记录")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(
                            isConfirmingClear
                                ? PulsePalette.amber
                                : VigilSettingsTheme.rowDescription
                        )
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(
                                    isConfirmingClear
                                        ? PulsePalette.amber.opacity(0.14)
                                        : Color.white.opacity(0.05)
                                )
                        )
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
            }
        }
    }

    private var kpiRow: some View {
        HStack(spacing: 8) {
            kpiTile(title: "触发次数", value: "\(summary.totalTriggered)", tint: VigilSettingsTheme.rowTitle)
            kpiTile(title: "成功率", value: Self.formatSuccessRate(summary), tint: PulsePalette.emerald)
            kpiTile(
                title: "累计省回",
                value: summary.totalReclaimedTokens > 0
                    ? WaveTelemetryFormatter.compactWindowTokenCount(summary.totalReclaimedTokens)
                    : "--",
                tint: PulsePalette.sky
            )
            kpiTile(
                title: "平均耗时",
                value: Self.formatDuration(summary.averageDurationMs) ?? "--",
                tint: VigilSettingsTheme.bodyEmphasis
            )
        }
    }

    private func kpiTile(title: String, value: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
            Text(value)
                .font(VigilSettingsTypography.kpiCompact)
                .monospacedDigit()
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private var filterPillsRow: some View {
        HStack(spacing: 6) {
            ForEach(AutoCompactAuditFilter.allCases, id: \.self) { filter in
                let count = allRecords.reduce(into: 0) { total, record in
                    if filter.matches(record) {
                        total += 1
                    }
                }
                VigilFilterPill(
                    title: filter.title,
                    count: allRecords.isEmpty ? nil : count,
                    isSelected: selectedFilter == filter
                ) {
                    withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
                        selectedFilter = filter
                    }
                }
            }
            Spacer(minLength: 0)
            if filteredRecords.count > Self.maxDisplayedRecords {
                Text("展示最近 \(Self.maxDisplayedRecords) 条")
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
            }
        }
    }

    @ViewBuilder
    private var recordsBody: some View {
        if store.isAutoCompactAuditLoading && snapshot == nil {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text("正在读取近 \(activeWindowDays) 天无头自动整理记录…")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
            )
        } else if displayedRecords.isEmpty {
            Text(
                selectedFilter == .all
                    ? "近 \(activeWindowDays) 天暂无无头自动整理记录。"
                    : "当前筛选下暂无记录。"
            )
            .font(VigilSettingsTypography.caption)
            .foregroundStyle(VigilSettingsTheme.metaText)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
            )
        } else {
            VStack(spacing: 4) {
                ForEach(displayedRecords) { record in
                    recordRow(record)
                }
            }
        }
    }

    private func recordRow(_ record: AutoCompactAuditRecord) -> some View {
        let toneColor = Self.outcomeColor(record.outcome)
        let sourceBadge = Self.triggerSourceBadge(for: record)
        let titleText = Self.recordTitle(record)
        let effectText = Self.formatCompactEffect(record)
        let durationText = Self.formatDuration(record.durationMs)
        let noteText = Self.secondaryNote(for: record)

        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 8) {
                Circle()
                    .fill(toneColor)
                    .frame(width: 6, height: 6)

                HStack(alignment: .center, spacing: 5) {
                    VigilSoftTag(
                        title: record.outcome.label,
                        tint: toneColor,
                        fillOpacity: 0.14
                    )

                    if let sourceBadge {
                        VigilSoftTag(
                            title: sourceBadge.title,
                            tint: sourceBadge.tint,
                            fillOpacity: sourceBadge.fillOpacity
                        )
                    }
                }

                Text(titleText)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 8)

                if let effectText {
                    Text(effectText)
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(
                            record.outcome == .succeeded
                                ? PulsePalette.emerald.opacity(0.92)
                                : VigilSettingsTheme.rowDescription
                        )
                        .lineLimit(1)
                }

                if let durationText {
                    Text(durationText)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                }

                Text(Self.formatTimestamp(record.ts))
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .frame(minWidth: 68, alignment: .trailing)
            }

            if let noteText {
                Text(noteText)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(
                        record.outcome == .failed || record.outcome == .timedOut
                            ? PulsePalette.coral.opacity(0.86)
                            : (record.outcome == .circuitBroken
                                ? PulsePalette.amber.opacity(0.88)
                                : VigilSettingsTheme.metaText)
                    )
                    .lineLimit(2)
                    .padding(.leading, 14)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private func armClearConfirmation() {
        confirmResetTask?.cancel()
        withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
            isConfirmingClear = true
        }
        confirmResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_500_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
                isConfirmingClear = false
            }
            confirmResetTask = nil
        }
    }

    private func resetClearConfirmation() {
        confirmResetTask?.cancel()
        confirmResetTask = nil
        isConfirmingClear = false
    }

    // MARK: - Formatting Helpers

    static func summaryLine(
        for snapshot: AutoCompactAuditSnapshot?,
        fallbackWindowDays: Int = 14,
        isLoading: Bool = false
    ) -> String {
        let days = {
            if let snapshotDays = snapshot?.windowDays, snapshotDays > 0 {
                return snapshotDays
            }
            return fallbackWindowDays > 0 ? fallbackWindowDays : 14
        }()
        guard let snapshot else {
            return isLoading
                ? "正在读取近 \(days) 天无头自动整理记录…"
                : "展开后查看近 \(days) 天无头自动整理记录"
        }
        let summary = snapshot.summary
        if summary.totalTriggered == 0 && summary.skippedCount == 0 && snapshot.records.isEmpty {
            return "近 \(days) 天暂无无头自动整理记录"
        }
        if summary.totalTriggered == 0 {
            if summary.skippedCount > 0 {
                return "近 \(days) 天暂无触发 · 已跳过 \(summary.skippedCount) 次"
            }
            return "近 \(days) 天暂无触发 · 共 \(snapshot.records.count) 条记录"
        }
        var parts = [
            "近 \(days) 天触发 \(summary.totalTriggered) 次",
            "成功 \(summary.succeededCount)",
        ]
        let failAndTimeout = summary.failedCount + summary.timedOutCount
        if failAndTimeout > 0 {
            parts.append("失败/超时 \(failAndTimeout)")
        }
        if summary.totalReclaimedTokens > 0 {
            let saved = WaveTelemetryFormatter.compactWindowTokenCount(summary.totalReclaimedTokens)
            parts.append("省回 \(saved) token")
        }
        return parts.joined(separator: " · ")
    }

    static func formatSuccessRate(_ summary: AutoCompactAuditSummary) -> String {
        guard summary.totalTriggered > 0 else { return "--" }
        let ratio = max(0, min(1, Double(summary.succeededCount) / Double(summary.totalTriggered)))
        return "\(Int((ratio * 100.0).rounded()))%"
    }

    static func formatDuration(_ durationMs: Double?) -> String? {
        guard let durationMs, durationMs.isFinite, durationMs >= 0 else { return nil }
        if durationMs < 1_000 {
            return "\(Int(durationMs.rounded()))ms"
        }
        let seconds = durationMs / 1_000.0
        if seconds < 60 {
            return seconds < 10
                ? String(format: "%.1fs", seconds)
                : "\(Int(seconds.rounded()))s"
        }
        let minutes = seconds / 60.0
        return String(format: "%.1fm", minutes)
    }

    static func formatCompactEffect(_ record: AutoCompactAuditRecord) -> String? {
        guard let before = record.tokensBefore, before > 0,
              let after = record.tokensAfter, after >= 0 else {
            return nil
        }
        let beforeText = WaveTelemetryFormatter.compactWindowTokenCount(before)
        let afterText = WaveTelemetryFormatter.compactWindowTokenCount(after)
        let ratio: Double? = {
            if let explicit = record.reclaimedRatio, explicit.isFinite {
                return max(0, min(1, explicit))
            }
            if before > after {
                return Double(before - after) / Double(before)
            }
            return nil
        }()
        if let ratio {
            let pct = Int((ratio * 100.0).rounded())
            return "\(beforeText) → \(afterText) (-\(pct)%)"
        }
        return "\(beforeText) → \(afterText)"
    }

    static func friendlyReasonText(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        switch trimmed.lowercased() {
        case "cooldown":
            return "冷却期内暂缓整理"
        case "insufficient_growth":
            return "净增长未达阈值"
        case "floor_saturated":
            return "压缩收益过低已熔断"
        case "repeated_failure":
            return "连续失败已熔断"
        case "below_threshold":
            return "未达整理阈值"
        case "turn_active", "busy":
            return "回合进行中已跳过"
        case "circuit_open", "circuit_broken":
            return "熔断保护期间暂缓"
        case "timeout", "timed_out":
            return "执行超时已中止"
        case "disabled":
            return "当前未启用自动整理"
        case "no_context":
            return "暂无可整理上下文"
        default:
            return trimmed
        }
    }

    static func secondaryNote(for record: AutoCompactAuditRecord) -> String? {
        switch record.outcome {
        case .succeeded:
            return nil
        case .skipped:
            return friendlyReasonText(record.skipReason) ?? friendlyReasonText(record.errorMessage)
        case .circuitBroken:
            let parts = [
                friendlyReasonText(record.circuitReason),
                friendlyReasonText(record.skipReason),
                friendlyReasonText(record.errorMessage),
            ].compactMap { $0 }
            return parts.isEmpty ? "已触发熔断保护" : parts.joined(separator: " · ")
        case .failed, .timedOut, .unknown:
            let parts = [
                friendlyReasonText(record.errorMessage),
                friendlyReasonText(record.circuitReason),
            ].compactMap { $0 }
            if !parts.isEmpty {
                return parts.joined(separator: " · ")
            }
            return record.outcome == .timedOut ? "执行超时已中止" : nil
        }
    }

    static func triggerSourceBadge(
        for record: AutoCompactAuditRecord
    ) -> (title: String, tint: Color, fillOpacity: Double)? {
        switch record.triggerSource.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "harness_native":
            let normalizedAgent = record.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let title = (normalizedAgent.contains("pi") || normalizedAgent == "multica")
                ? "Pi 原生"
                : "宿主原生"
            return (title: title, tint: PulsePalette.sky, fillOpacity: 0.12)
        case "vigil_auto":
            return (title: "Vigil 自动", tint: PulsePalette.emerald, fillOpacity: 0.10)
        case "user_manual", "manual":
            return (title: "手动整理", tint: VigilSettingsTheme.rowDescription, fillOpacity: 0.10)
        default:
            return nil
        }
    }

    private static func recordTitle(_ record: AutoCompactAuditRecord) -> String {
        let project = ContextPolicySectionView.trimmedNonEmpty(record.projectName)
            ?? ContextPolicySectionView.displayAgentName(for: record.agentType)
        if let issue = ContextPolicySectionView.trimmedNonEmpty(record.externalTaskIdentifier) {
            return "\(project) · \(issue)"
        }
        return project
    }

    private static func outcomeColor(_ outcome: AutoCompactAuditOutcome) -> Color {
        switch outcome.semanticTone {
        case "emerald": return PulsePalette.emerald
        case "coral": return PulsePalette.coral
        case "amber": return PulsePalette.amber
        default: return VigilSettingsTheme.metaText
        }
    }

    private static func formatTimestamp(_ timestampMs: Double, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard timestampMs.isFinite, timestampMs > 0 else { return "--" }
        let date = Date(timeIntervalSince1970: timestampMs / 1000.0)
        let components = calendar.dateComponents([.month, .day, .hour, .minute], from: date)
        guard let month = components.month,
              let day = components.day,
              let hour = components.hour,
              let minute = components.minute else {
            return "--"
        }
        if calendar.isDate(date, inSameDayAs: now) {
            return String(format: "%02d:%02d", hour, minute)
        }
        if calendar.isDateInYesterday(date) {
            return String(format: "昨天 %02d:%02d", hour, minute)
        }
        return String(format: "%02d-%02d %02d:%02d", month, day, hour, minute)
    }
}

// MARK: - 缓存保活审计记录（Cache Keepalive Audit）

private enum CacheKeepaliveAuditFilter: String, CaseIterable, Hashable {
    case all
    case warmed
    case skipped
    case issue

    var title: String {
        switch self {
        case .all: return "全部"
        case .warmed: return "已续温"
        case .skipped: return "已跳过"
        case .issue: return "异常"
        }
    }

    func matches(_ record: CacheKeepaliveAuditRecord) -> Bool {
        switch self {
        case .all:
            return true
        case .warmed:
            return record.outcome.isWarmed
        case .skipped:
            return record.outcome == .skipped
        case .issue:
            return record.outcome.isIssue
        }
    }
}

private struct CacheKeepaliveSidecarRow: View {
    let store: PulseStore

    private var status: CacheKeepaliveSidecarStatus? {
        store.cacheKeepaliveAudit?.agySidecarStatus
    }

    private var shouldShowRow: Bool {
        if store.cacheKeepaliveAudit == nil {
            return true
        }
        switch status {
        case .running, .installedInactive, .notInstalled:
            return true
        case .notApplicable, .unknown, .none:
            return false
        }
    }

    private var trimmedFeedback: String? {
        guard let raw = store.cacheKeepaliveSidecarFeedback?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    var body: some View {
        if shouldShowRow {
            VStack(spacing: 0) {
                VigilSettingsDivider()

                VStack(alignment: .leading, spacing: 6) {
                    rowContent

                    if let feedback = trimmedFeedback {
                        Text(feedback)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.leading, 18)
            }
        }
    }

    @ViewBuilder
    private var rowContent: some View {
        if store.cacheKeepaliveAudit == nil {
            VigilSettingsRow(
                title: "Antigravity 保活组件",
                description: "检测组件状态中…"
            ) {
                EmptyView()
            }
        } else {
            switch status {
            case .running:
                VigilSettingsRow(
                    title: "Antigravity 保活组件",
                    description: "Pi 原生与 Antigravity Sidecar 均已就绪"
                ) {
                    HStack(spacing: 8) {
                        VigilSoftTag(
                            title: "运行中",
                            tint: PulsePalette.emerald,
                            fillOpacity: 0.14
                        )

                        VigilActionButton(
                            title: store.isCacheKeepaliveSidecarBusy ? "处理中…" : "卸载",
                            tone: .neutral,
                            compact: true
                        ) {
                            store.installAgyKeepaliveSidecar(uninstall: true)
                        }
                        .disabled(store.isCacheKeepaliveSidecarBusy)
                        .opacity(store.isCacheKeepaliveSidecarBusy ? 0.6 : 1.0)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }

            case .installedInactive:
                VigilSettingsRow(
                    title: "Antigravity 保活组件",
                    description: "请在 Antigravity 插件页启用 Vigil Keepalive Sidecar（必要时重启 Antigravity）"
                ) {
                    HStack(spacing: 8) {
                        VigilSoftTag(
                            title: "已安装 · 待启用",
                            tint: PulsePalette.amber,
                            fillOpacity: 0.14
                        )

                        VigilActionButton(
                            title: "重新检测",
                            tone: .neutral,
                            compact: true
                        ) {
                            store.refreshCacheKeepaliveAudit()
                        }
                        .disabled(store.isCacheKeepaliveAuditLoading || store.isCacheKeepaliveSidecarBusy)
                        .opacity((store.isCacheKeepaliveAuditLoading || store.isCacheKeepaliveSidecarBusy) ? 0.6 : 1.0)
                        .focusable(false)
                        .focusEffectDisabled()

                        VigilActionButton(
                            title: store.isCacheKeepaliveSidecarBusy ? "处理中…" : "卸载",
                            tone: .neutral,
                            compact: true
                        ) {
                            store.installAgyKeepaliveSidecar(uninstall: true)
                        }
                        .disabled(store.isCacheKeepaliveSidecarBusy)
                        .opacity(store.isCacheKeepaliveSidecarBusy ? 0.6 : 1.0)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }

            case .notInstalled:
                VigilSettingsRow(
                    title: "Antigravity 保活组件",
                    description: "一键安装零 MCP、零规则的极简 Antigravity 保活组件；Pi 已随接入自动就绪"
                ) {
                    VigilActionButton(
                        title: store.isCacheKeepaliveSidecarBusy ? "接入中…" : "一键接入",
                        tone: .accent,
                        compact: true
                    ) {
                        store.installAgyKeepaliveSidecar(uninstall: false)
                    }
                    .disabled(store.isCacheKeepaliveSidecarBusy)
                    .opacity(store.isCacheKeepaliveSidecarBusy ? 0.6 : 1.0)
                    .focusable(false)
                    .focusEffectDisabled()
                }

            case .notApplicable, .unknown, .none:
                EmptyView()
            }
        }
    }
}

struct CacheKeepaliveAuditSection: View {
    let store: PulseStore

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = false
    @State private var isChevronHovered = false
    @State private var selectedFilter: CacheKeepaliveAuditFilter = .all
    @State private var isConfirmingClear = false
    @State private var confirmResetTask: Task<Void, Never>?

    private static let windowOptions: [Int] = [7, 14, 30]
    private static let maxDisplayedRecords = 20

    private var snapshot: CacheKeepaliveAuditSnapshot? {
        store.cacheKeepaliveAudit
    }

    private var activeWindowDays: Int {
        if let days = snapshot?.windowDays, days > 0 {
            return days
        }
        return store.cacheKeepaliveAuditWindowDays > 0 ? store.cacheKeepaliveAuditWindowDays : 14
    }

    private var summary: CacheKeepaliveAuditSummary {
        snapshot?.summary ?? .empty(windowDays: activeWindowDays)
    }

    private var allRecords: [CacheKeepaliveAuditRecord] {
        snapshot?.records ?? []
    }

    private var filteredRecords: [CacheKeepaliveAuditRecord] {
        allRecords.filter { selectedFilter.matches($0) }
    }

    private var displayedRecords: [CacheKeepaliveAuditRecord] {
        Array(filteredRecords.prefix(Self.maxDisplayedRecords))
    }

    private var hasAnyData: Bool {
        !allRecords.isEmpty || summary.totalRecords > 0 || summary.warmedCount > 0 || summary.skippedCount > 0
    }

    private var summaryDescription: String {
        Self.summaryLine(
            for: snapshot,
            fallbackWindowDays: store.cacheKeepaliveAuditWindowDays,
            isLoading: store.isCacheKeepaliveAuditLoading
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            headerRow

            VigilCollapsibleSubRow(isVisible: isExpanded) {
                expandedContent
            }
        }
        .onAppear {
            if store.cacheKeepaliveAudit == nil && !store.isCacheKeepaliveAuditLoading {
                store.refreshCacheKeepaliveAudit()
            }
        }
        .onDisappear {
            resetClearConfirmation()
        }
    }

    private var headerRow: some View {
        VigilSettingsRow(
            title: "缓存保活审计记录",
            description: summaryDescription
        ) {
            HStack(spacing: 8) {
                if summary.missColdCount > 0 {
                    VigilSoftTag(
                        title: "冷断 \(summary.missColdCount) 次",
                        tint: PulsePalette.amber,
                        fillOpacity: 0.14
                    )
                }

                Text(summary.warmedCount > 0 ? "\(summary.warmedCount) 次" : "暂无")
                    .font(VigilSettingsTypography.captionMedium)
                    .monospacedDigit()
                    .foregroundStyle(
                        summary.warmedCount > 0
                            ? PulsePalette.emerald
                            : VigilSettingsTheme.metaText
                    )
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        Capsule(style: .continuous)
                            .fill(
                                summary.warmedCount > 0
                                    ? PulsePalette.emerald.opacity(0.14)
                                    : Color.white.opacity(0.06)
                            )
                    )

                Button {
                    let willExpand = !isExpanded
                    withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                        isExpanded = willExpand
                        if !willExpand {
                            resetClearConfirmation()
                        }
                    }
                    if willExpand && store.cacheKeepaliveAudit == nil {
                        store.refreshCacheKeepaliveAudit()
                    }
                } label: {
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(
                            isExpanded
                                ? Color.white.opacity(isChevronHovered ? 0.90 : 0.66)
                                : Color.white.opacity(isChevronHovered ? 0.96 : 0.78)
                        )
                        .frame(width: 24, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(
                                    Color.white.opacity(
                                        isExpanded
                                            ? (isChevronHovered ? 0.08 : 0.04)
                                            : (isChevronHovered ? 0.12 : 0.065)
                                    )
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(
                                            Color.white.opacity(
                                                isExpanded
                                                    ? (isChevronHovered ? 0.15 : 0.07)
                                                    : (isChevronHovered ? 0.20 : 0.10)
                                            ),
                                            lineWidth: 1
                                        )
                                )
                        )
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { isChevronHovered = $0 }
                .accessibilityLabel(isExpanded ? "收起缓存保活审计记录" : "展开缓存保活审计记录")
            }
        }
    }

    private var expandedContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            toolbarRow
            kpiRow
            filterPillsRow
            recordsBody
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var toolbarRow: some View {
        HStack(alignment: .center, spacing: 8) {
            VigilSegmentedPicker(
                options: Self.windowOptions,
                selection: store.cacheKeepaliveAuditWindowDays,
                titleForOption: { "\($0) 天" },
                expands: false
            ) { days in
                guard days != store.cacheKeepaliveAuditWindowDays else { return }
                store.refreshCacheKeepaliveAudit(windowDays: days)
            }
            .accessibilityLabel("缓存保活审计记录时间窗")

            Spacer(minLength: 8)

            VigilActionButton(
                title: store.isCacheKeepaliveAuditLoading ? "读取中…" : "刷新",
                icon: "arrow.clockwise",
                tone: .neutral,
                compact: true
            ) {
                store.refreshCacheKeepaliveAudit()
            }
            .disabled(store.isCacheKeepaliveAuditLoading)
            .opacity(store.isCacheKeepaliveAuditLoading ? 0.6 : 1.0)
            .focusable(false)
            .focusEffectDisabled()

            if hasAnyData {
                Button {
                    if isConfirmingClear {
                        resetClearConfirmation()
                        withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                            selectedFilter = .all
                        }
                        store.clearCacheKeepaliveAudit()
                    } else {
                        armClearConfirmation()
                    }
                } label: {
                    Text(isConfirmingClear ? "确认清空" : "清空")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(
                            isConfirmingClear
                                ? PulsePalette.amber
                                : VigilSettingsTheme.rowDescription
                        )
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(
                                    isConfirmingClear
                                        ? PulsePalette.amber.opacity(0.14)
                                        : Color.white.opacity(0.05)
                                )
                        )
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
            }
        }
    }

    private var kpiRow: some View {
        HStack(spacing: 8) {
            kpiTile(title: "续温次数", value: "\(summary.warmedCount)", tint: VigilSettingsTheme.rowTitle)
            kpiTile(title: "护栏跳过", value: "\(summary.skippedCount)", tint: VigilSettingsTheme.bodyEmphasis)
            kpiTile(
                title: "冷断熔断",
                value: "\(summary.missColdCount)",
                tint: summary.missColdCount > 0 ? PulsePalette.amber : VigilSettingsTheme.rowDescription
            )
            kpiTile(
                title: "预计省下",
                value: Self.formatSavedTokens(summary.estimatedSavedTokens),
                tint: PulsePalette.emerald
            )
        }
    }

    private func kpiTile(title: String, value: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
            Text(value)
                .font(VigilSettingsTypography.kpiCompact)
                .monospacedDigit()
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private var filterPillsRow: some View {
        HStack(spacing: 6) {
            ForEach(CacheKeepaliveAuditFilter.allCases, id: \.self) { filter in
                let count = allRecords.reduce(into: 0) { total, record in
                    if filter.matches(record) {
                        total += 1
                    }
                }
                VigilFilterPill(
                    title: filter.title,
                    count: allRecords.isEmpty ? nil : count,
                    isSelected: selectedFilter == filter
                ) {
                    withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
                        selectedFilter = filter
                    }
                }
            }
            Spacer(minLength: 0)
            if filteredRecords.count > Self.maxDisplayedRecords {
                Text("展示最近 \(Self.maxDisplayedRecords) 条")
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
            }
        }
    }

    @ViewBuilder
    private var recordsBody: some View {
        if store.isCacheKeepaliveAuditLoading && snapshot == nil {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text("正在读取近 \(activeWindowDays) 天缓存保活记录…")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
            )
        } else if displayedRecords.isEmpty {
            Text(
                selectedFilter == .all
                    ? "近 \(activeWindowDays) 天暂无缓存保活记录。"
                    : "当前筛选下暂无记录。"
            )
            .font(VigilSettingsTypography.caption)
            .foregroundStyle(VigilSettingsTheme.metaText)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
            )
        } else {
            VStack(spacing: 4) {
                ForEach(displayedRecords) { record in
                    recordRow(record)
                }
            }
        }
    }

    private func recordRow(_ record: CacheKeepaliveAuditRecord) -> some View {
        let toneColor = Self.outcomeColor(record.outcome)
        let titleText = Self.recordTitle(record)
        let badgeText = Self.capabilityLabel(record.capability)
        let metricText = Self.formatRecordMetric(record)
        let noteText = Self.secondaryNote(for: record)

        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 8) {
                Circle()
                    .fill(toneColor)
                    .frame(width: 6, height: 6)

                HStack(alignment: .center, spacing: 5) {
                    VigilSoftTag(
                        title: record.outcome.label,
                        tint: toneColor,
                        fillOpacity: 0.14
                    )

                    VigilSoftTag(
                        title: badgeText,
                        tint: record.capability == .alertOnly
                            ? VigilSettingsTheme.rowDescription
                            : PulsePalette.sky,
                        fillOpacity: 0.11
                    )
                }

                Text(titleText)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 8)

                if let metricText {
                    Text(metricText)
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(
                            record.outcome == .hit
                                ? PulsePalette.emerald.opacity(0.92)
                                : VigilSettingsTheme.rowDescription
                        )
                        .lineLimit(1)
                }

                Text(Self.formatTimestamp(record.ts))
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .frame(minWidth: 68, alignment: .trailing)
            }

            if let noteText {
                Text(noteText)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(
                        record.outcome == .failed
                            ? PulsePalette.coral.opacity(0.86)
                            : (record.outcome == .missCold
                                ? PulsePalette.amber.opacity(0.88)
                                : VigilSettingsTheme.metaText)
                    )
                    .lineLimit(2)
                    .padding(.leading, 14)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private func armClearConfirmation() {
        confirmResetTask?.cancel()
        withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
            isConfirmingClear = true
        }
        confirmResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_500_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : VigilSettingsMotion.hover) {
                isConfirmingClear = false
            }
            confirmResetTask = nil
        }
    }

    private func resetClearConfirmation() {
        confirmResetTask?.cancel()
        confirmResetTask = nil
        isConfirmingClear = false
    }

    // MARK: - Formatting Helpers

    static func summaryLine(
        for snapshot: CacheKeepaliveAuditSnapshot?,
        fallbackWindowDays: Int = 14,
        isLoading: Bool = false
    ) -> String {
        let days = {
            if let snapshotDays = snapshot?.windowDays, snapshotDays > 0 {
                return snapshotDays
            }
            return fallbackWindowDays > 0 ? fallbackWindowDays : 14
        }()
        guard let snapshot else {
            return isLoading
                ? "正在读取近 \(days) 天缓存保活记录…"
                : "展开后查看近 \(days) 天续温、跳过与预计节省记录"
        }
        let summary = snapshot.summary
        if summary.totalRecords == 0 && summary.warmedCount == 0 && summary.skippedCount == 0 && snapshot.records.isEmpty {
            return "近 \(days) 天暂无缓存保活记录"
        }
        var parts: [String] = []
        if summary.warmedCount > 0 {
            parts.append("近 \(days) 天续温 \(summary.warmedCount) 次")
        } else {
            parts.append("近 \(days) 天暂无续温")
        }
        if summary.skippedCount > 0 {
            parts.append("跳过 \(summary.skippedCount)")
        }
        if summary.missColdCount > 0 {
            parts.append("冷断 \(summary.missColdCount)")
        }
        if summary.estimatedSavedTokens > 0 {
            parts.append("预计省 \(WaveTelemetryFormatter.compactWindowTokenCount(summary.estimatedSavedTokens))")
        }
        return parts.joined(separator: " · ")
    }

    static func formatSavedTokens(_ tokens: Int) -> String {
        guard tokens > 0 else { return "--" }
        return WaveTelemetryFormatter.compactWindowTokenCount(tokens)
    }

    static func friendlyGuardReason(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        switch trimmed.lowercased() {
        case "cost_unprofitable":
            return "读费率偏高"
        case "host_on_battery":
            return "电池暂停"
        case "host_sleeping":
            return "休眠暂停"
        case "host_screen_locked":
            return "锁屏暂停"
        case "host_low_power":
            return "低电量暂停"
        case "max_pings_reached":
            return "达上限"
        case "unsupported_agent":
            return "仅提醒客户端"
        case "sidecar_unavailable":
            return "Sidecar 未就绪"
        case "session_paused":
            return "手动暂停"
        case "long_ttl_exempt":
            return "长缓存豁免"
        case "already_cold":
            return "已过期"
        default:
            return trimmed
        }
    }

    static func capabilityLabel(_ capability: CacheKeepaliveCapability) -> String {
        switch capability {
        case .nativeSilent: return "原生无感"
        case .nativeTurn: return "Sidecar"
        case .alertOnly: return "仅提醒"
        }
    }

    static func secondaryNote(for record: CacheKeepaliveAuditRecord) -> String? {
        switch record.outcome {
        case .hit, .dispatched:
            return nil
        case .skipped:
            if record.capability == .nativeTurn,
               record.guardReason?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "unsupported_agent" {
                return "Sidecar 未就绪"
            }
            return friendlyGuardReason(record.guardReason) ?? friendlyGuardReason(record.errorMessage)
        case .missCold:
            let parts = [
                friendlyGuardReason(record.guardReason),
                friendlyGuardReason(record.errorMessage),
            ].compactMap { $0 }
            return parts.isEmpty ? "续温后未命中缓存，已停止保活" : parts.joined(separator: " · ")
        case .failed, .unknown:
            let parts = [
                friendlyGuardReason(record.errorMessage),
                friendlyGuardReason(record.guardReason),
            ].compactMap { $0 }
            return parts.isEmpty ? nil : parts.joined(separator: " · ")
        }
    }

    private static func formatRecordMetric(_ record: CacheKeepaliveAuditRecord) -> String? {
        if let saved = record.estimatedSavedTokens, saved > 0 {
            return "省 \(WaveTelemetryFormatter.compactWindowTokenCount(saved))"
        }
        if let pingIndex = record.pingIndex, let maxPings = record.maxPings, maxPings > 0 {
            return "\(pingIndex)/\(maxPings) 次"
        }
        if let readTokens = record.cacheReadTokens, readTokens > 0 {
            return "读 \(WaveTelemetryFormatter.compactWindowTokenCount(readTokens))"
        }
        return nil
    }

    private static func recordTitle(_ record: CacheKeepaliveAuditRecord) -> String {
        let project = ContextPolicySectionView.trimmedNonEmpty(record.projectName)
            ?? ContextPolicySectionView.displayAgentName(for: record.agentType)
        if let model = ContextPolicySectionView.trimmedNonEmpty(record.model) {
            return "\(project) · \(model)"
        }
        return project
    }

    private static func outcomeColor(_ outcome: CacheKeepaliveAuditOutcome) -> Color {
        switch outcome.semanticTone {
        case "emerald": return PulsePalette.emerald
        case "sky": return PulsePalette.sky
        case "amber": return PulsePalette.amber
        case "coral": return PulsePalette.coral
        default: return VigilSettingsTheme.metaText
        }
    }

    private static func formatTimestamp(_ timestampMs: Double, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard timestampMs.isFinite, timestampMs > 0 else { return "--" }
        let date = Date(timeIntervalSince1970: timestampMs / 1000.0)
        let components = calendar.dateComponents([.month, .day, .hour, .minute], from: date)
        guard let month = components.month,
              let day = components.day,
              let hour = components.hour,
              let minute = components.minute else {
            return "--"
        }
        if calendar.isDate(date, inSameDayAs: now) {
            return String(format: "%02d:%02d", hour, minute)
        }
        if calendar.isDateInYesterday(date) {
            return String(format: "昨天 %02d:%02d", hour, minute)
        }
        return String(format: "%02d-%02d %02d:%02d", month, day, hour, minute)
    }
}

// MARK: - 底部独立入口: 关于与卸载

private struct SettingsSidebarView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel
    @Binding var scrollToTopNonce: Int

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hoveredTab: SettingsTab?
    @State private var isSearchBarHovered: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // 透明标题栏安全区已避开红黄绿交通灯，仅留 8pt 视觉间距以对齐右侧内容区顶部
            VigilSidebarBrandHeader()
                .padding(.top, 8)
                .padding(.horizontal, 16)
                .padding(.bottom, 12)

            // ⌘K 全局搜索触发条
            Button {
                navigation.presentSearch()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    Text("搜索设置项")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(Color.white.opacity(isSearchBarHovered ? 0.78 : 0.54))
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    Text("⌘K")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(VigilSettingsTheme.groupBackground)
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                                )
                        )
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(Color.white.opacity(isSearchBarHovered ? 0.065 : 0.036))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                        )
                )
                .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous))
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .keyboardShortcut("k", modifiers: .command)
            .onHover { isSearchBarHovered = $0 }
            .padding(.top, 8)
            .padding(.horizontal, 12)
            .padding(.bottom, 16)

            // 配置组
            VStack(alignment: .leading, spacing: 3) {
                Text("配置")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 3)

                ForEach(SettingsTab.configTabs) { tab in
                    sidebarButton(for: tab)
                }
            }
            .padding(.horizontal, 12)

            // 观测组
            VStack(alignment: .leading, spacing: 3) {
                Text("观测")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 3)

                ForEach(SettingsTab.observeTabs) { tab in
                    sidebarButton(for: tab)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 18)

            Spacer(minLength: 16)

            VigilSidebarLinksRow()
                .padding(.horizontal, 16)
                .padding(.bottom, 10)

            Rectangle()
                .fill(VigilSettingsTheme.sectionDivider)
                .frame(height: 1)
                .padding(.horizontal, 12)
                .padding(.bottom, 8)

            sidebarAboutFooterButton
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
        }
        .background(VigilSettingsTheme.sidebarBackground)
    }

    private var sidebarAboutFooterButton: some View {
        let isSelected = navigation.selectedTab == .about
        let isHovered = hoveredTab == .about

        return Button {
            if navigation.selectedTab == .about {
                scrollToTopNonce &+= 1
            } else {
                navigation.navigate(to: .about)
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: SettingsTab.about.icon)
                    .font(isSelected ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                    .foregroundStyle(
                        isSelected
                            ? PulsePalette.sky
                            : Color.white.opacity(isHovered ? 0.84 : 0.56)
                    )
                    .frame(width: 16, alignment: .center)

                Text(SettingsTab.about.title)
                    .font(isSelected ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                    .foregroundStyle(
                        isSelected
                            ? VigilSettingsTheme.pageTitle
                            : Color.white.opacity(isHovered ? 0.88 : 0.62)
                    )
                    .lineLimit(1)
                    .layoutPriority(1)

                Spacer(minLength: 4)

                HStack(spacing: 4) {
                    Circle()
                        .fill(store.isConnected ? PulsePalette.emerald : PulsePalette.amber)
                        .frame(width: 6, height: 6)

                    Text(store.isConnected ? "运行中" : "重连中")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }
                .fixedSize()
                .help(store.isConnected ? "后台守护进程运行中" : "后台守护进程重连中")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous))
            .background {
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(Color.white.opacity(isSelected ? 0.08 : (isHovered ? 0.045 : 0.0)))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(Color.white.opacity(isSelected ? 0.12 : 0.0), lineWidth: 1)
                    )
            }
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredTab = hovering ? .about : (hoveredTab == .about ? nil : hoveredTab)
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: isSelected)
    }

    private func sidebarButton(for tab: SettingsTab) -> some View {
        let isSelected = navigation.selectedTab == tab
        let isHovered = hoveredTab == tab

        return Button {
            if navigation.selectedTab == tab {
                scrollToTopNonce &+= 1
            } else {
                navigation.navigate(to: tab)
            }
        } label: {
            HStack(spacing: 9) {
                Image(systemName: tab.icon)
                    .font(isSelected ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                    .foregroundStyle(
                        isSelected
                            ? PulsePalette.sky
                            : Color.white.opacity(isHovered ? 0.84 : 0.56)
                    )
                    .frame(width: 16, alignment: .center)

                Text(tab.title)
                    .font(isSelected ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                    .foregroundStyle(
                        isSelected
                            ? VigilSettingsTheme.pageTitle
                            : Color.white.opacity(isHovered ? 0.88 : 0.62)
                    )
                    .lineLimit(1)

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous))
            .background {
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(Color.white.opacity(isSelected ? 0.08 : (isHovered ? 0.045 : 0.0)))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(Color.white.opacity(isSelected ? 0.12 : 0.0), lineWidth: 1)
                    )
            }
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredTab = hovering ? tab : (hoveredTab == tab ? nil : hoveredTab)
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: isSelected)
    }
}

private struct AboutSettingsTab: View {
    let store: PulseStore
    let accessibilityMonitor: AccessibilityTrustMonitor
    let loginItemModel: LoginItemStatusModel
    let navigation: SettingsNavigationModel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var automaticallyChecksForUpdates: Bool = true
    @State private var lastCheckDescription: String? = nil
    @State private var isRefreshedState = false
    @State private var refreshRotationDegrees: Double = 0
    @State private var refreshResetTask: Task<Void, Never>?
    @State private var diagnosticPreview: DiagnosticBundlePreview?
    @State private var isBuildingDiagnosticPreview = false
    @State private var isDiagnosticsExpanded = false
    @State private var isArtifactsExpanded = false
    @State private var isResetExpanded = false

    var body: some View {
        VigilAboutBrandHeroCard(
            versionText: formattedBundleVersion
        )

        // Card 1: 系统权限、后台服务与更新（4 条平铺行）
        VigilSettingsSection("系统权限、后台服务与更新") {
            VigilSettingsRow(
                title: "macOS 辅助功能权限",
                description: "用于感知焦点窗口变化并在灵动岛就近显示状态"
            ) {
                HStack(spacing: 10) {
                    VigilStatusBadge(
                        title: accessibilityMonitor.isTrusted ? "已授权" : "待授权",
                        tint: accessibilityMonitor.isTrusted ? PulsePalette.emerald : PulsePalette.amber
                    )
                    if !accessibilityMonitor.isTrusted {
                        VigilActionButton(
                            title: "前往授权",
                            icon: "lock.shield",
                            tone: .accent,
                            compact: true
                        ) {
                            accessibilityMonitor.openAccessibilitySettings()
                        }
                    }
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "开机自动启动",
                description: "登录 macOS 时静默启动伴生监护服务"
            ) {
                VigilAnimatedToggle(
                    isOn: loginItemModel.isEnabled,
                    accessibilityTitle: "开机自动启动"
                ) { enabled in
                    loginItemModel.setEnabled(enabled)
                }
            } footer: {
                if loginItemModel.requiresApproval {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.circle")
                            .font(VigilSettingsTypography.controlStrong)
                            .foregroundStyle(PulsePalette.amber)
                        Text("系统正在等待你在「系统设置 → 通用 → 登录项」中批准 Vigil 自启。")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(PulsePalette.amber.opacity(0.92))
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 8)
                        VigilActionButton(title: "打开登录项设置", tone: .neutral, compact: true) {
                            loginItemModel.openSystemLoginItemsSettings()
                        }
                    }
                    .padding(.top, 2)
                } else if let errorMessage = loginItemModel.errorMessage {
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: "info.circle")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(PulsePalette.warn)
                            .padding(.top, 2)
                        Text(errorMessage)
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(PulsePalette.warn.opacity(0.92))
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.top, 2)
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "后台监听服务 (Daemon)",
                description: "负责规则匹配、缓存心跳与会话事件聚合"
            ) {
                HStack(spacing: 10) {
                    VigilStatusBadge(
                        title: store.isConnected ? "运行中" : "重连中",
                        tint: store.isConnected ? PulsePalette.emerald : PulsePalette.amber
                    )

                    VigilActionButton(
                        title: store.isConnected ? "重启" : "启动",
                        icon: store.isConnected ? "arrow.triangle.2.circlepath" : "play.fill",
                        tone: store.isConnected ? .neutral : .emerald,
                        compact: true
                    ) {
                        if store.isConnected {
                            store.restartLocalDaemon()
                        } else {
                            store.startLocalDaemon()
                        }
                    }
                    .disabled(store.isDaemonActionInFlight)
                    .opacity(store.isDaemonActionInFlight ? 0.55 : 1.0)

                    VigilGhostLinkButton(title: "刷新", icon: "arrow.clockwise") {
                        store.refreshDaemonLifecycle()
                        triggerReconnectAndRefresh()
                    }
                    .disabled(store.isDaemonActionInFlight)
                    .opacity(store.isDaemonActionInFlight ? 0.55 : 1.0)
                }
            } footer: {
                if let notice = store.lastDaemonActionNotice?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !notice.isEmpty {
                    Text(notice)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 2)
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "自动检查更新",
                description: lastCheckDescription ?? (
                    VigilUpdater.shared.isSparkleAvailable
                        ? "后台静默检测新版本并提示安装（当前 \(formattedBundleVersion)）"
                        : "本地开发构建（当前 \(formattedBundleVersion)）"
                )
            ) {
                HStack(spacing: 10) {
                    VigilActionButton(
                        title: "检查更新",
                        icon: "arrow.down.circle",
                        tone: .neutral,
                        compact: true
                    ) {
                        VigilUpdater.shared.checkForUpdates()
                        lastCheckDescription = VigilUpdater.shared.lastCheckDescription
                    }

                    VigilAnimatedToggle(
                        isOn: automaticallyChecksForUpdates,
                        accessibilityTitle: "自动检查更新"
                    ) { enabled in
                        automaticallyChecksForUpdates = enabled
                        VigilUpdater.shared.automaticallyChecksForUpdates = enabled
                    }
                }
            }
        }
        .task {
            await Task.yield()
            loginItemModel.refresh()
            store.refreshDaemonLifecycle()
            automaticallyChecksForUpdates = VigilUpdater.shared.automaticallyChecksForUpdates
            lastCheckDescription = VigilUpdater.shared.lastCheckDescription
        }
        .onAppear {
            accessibilityMonitor.startPolling()
            applyPendingAboutDisclosureIfNeeded()
        }
        .onChange(of: navigation.aboutDisclosureNonce) { _, _ in
            applyPendingAboutDisclosureIfNeeded()
        }
        .onDisappear {
            accessibilityMonitor.stopPolling()
            refreshResetTask?.cancel()
            refreshResetTask = nil
        }

        // Card 2: 排障、数据与卸载（按需展开）
        VigilSettingsSection("排障、数据与卸载（按需展开）") {
            VigilDisclosureRow(
                title: "诊断日志与连接排障",
                summary: store.isConnected
                    ? "Daemon 连接正常 · 导出诊断包"
                    : "重连中 · 查看日志与排障",
                summaryTint: store.isConnected ? VigilSettingsTheme.rowDescription : PulsePalette.amber,
                isExpanded: $isDiagnosticsExpanded
            ) {
                TelemetryTopologySchematicBanner(
                    isConnected: store.isConnected,
                    isAccessibilityTrusted: accessibilityMonitor.isTrusted,
                    activeSessionCount: store.activeSessionCount
                )
                .padding(.horizontal, 16)
                .padding(.vertical, 12)

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "Vigil 后台服务连接",
                    description: store.isConnected
                        ? "已连接 · \(store.activeSessionCount) 个活跃会话实时同步"
                        : "未连接 · 客户端正在自动重试"
                ) {
                    HStack(spacing: 8) {
                        VigilGhostLinkButton(title: "复制本机通信地址", icon: "doc.on.doc") {
                            store.copyToClipboard(store.socketPath, toast: "本机通信地址已复制")
                        }
                        .help(store.socketPath)

                        VigilActionButton(
                            title: isRefreshedState ? "已刷新" : "立即重连",
                            icon: isRefreshedState ? "checkmark" : "arrow.clockwise",
                            tone: isRefreshedState ? .emerald : .neutral,
                            compact: true,
                            iconRotationDegrees: refreshRotationDegrees
                        ) {
                            triggerReconnectAndRefresh()
                        }
                    }
                }
                .monospacedDigit()

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "开机保持后台运行，异常退出自动重启",
                    description: "写入 ~/Library/LaunchAgents，异常退出 3 秒后自动拉起"
                ) {
                    VigilAnimatedToggle(
                        isOn: store.daemonProbe.launchAgentInstalled,
                        accessibilityTitle: "开机保持后台运行，异常退出后自动重启",
                        isDisabled: !store.daemonProbe.canManageLocally || store.isDaemonActionInFlight
                    ) { next in
                        store.setLaunchAgentEnabled(next)
                    }
                }

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "运行追踪日志",
                    tooltip: "本地日志目录：~/Library/Logs/Vigil"
                ) {
                    VigilActionButton(
                        title: "打开日志目录",
                        icon: "folder",
                        tone: .neutral,
                        compact: true
                    ) {
                        SettingsWindowController.openLogsDirectory()
                    }
                }

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "导出脱敏诊断包",
                    description: "汇总最近 20 分钟脱敏运行追踪（先本地预览再导出）"
                ) {
                    VigilActionButton(
                        title: isBuildingDiagnosticPreview ? "正在生成…" : "预览并导出",
                        icon: "doc.badge.gearshape",
                        tone: .accent,
                        compact: true
                    ) {
                        triggerBuildDiagnosticPreview()
                    }
                }

                VigilSettingsDivider()

                VigilSettingsRow(title: "灵动岛操作演示") {
                    VigilActionButton(
                        title: "开始演示",
                        icon: "play.circle.fill",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.replayOnboardingGuide()
                    }
                }
            }

            VigilSettingsDivider()

            VigilDisclosureRow(
                title: "Vigil 写入的本机文件与清理",
                summary: "查看与安全还原",
                isExpanded: $isArtifactsExpanded
            ) {
                ManagedArtifactsView(
                    store: store,
                    showPageHeader: false,
                    displayMode: .uninstallOnly,
                    onUpgradeToL3: { draft in
                        navigation.openPolicyRuleDraft(draft)
                    },
                    onNarrowPolicyGuard: { item in
                        navigation.inspectPolicyGuardArtifact(item)
                    },
                    onOpenInventory: {
                        navigation.openRulesCleanup(filter: .unused)
                        navigation.requestScroll(to: "vigil-managed-artifacts-inventory")
                    }
                )
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }

            VigilSettingsDivider()

            VigilDisclosureRow(
                title: "恢复默认设置 / 重置",
                summary: "查看选项",
                summaryTint: PulsePalette.coral,
                isExpanded: $isResetExpanded
            ) {
                VigilSettingsRow(
                    title: "恢复默认配置",
                    description: "将灵动岛停靠、完成提示时长与自动重试等偏好全部还原为默认推荐值。"
                ) {
                    VigilTwoStepResetControl {
                        store.resetPreferencesToDefaults()
                    }
                }
            }
        }
        .sheet(item: $diagnosticPreview) { preview in
            DiagnosticBundlePreviewSheet(preview: preview, store: store)
        }
    }

    private func applyPendingAboutDisclosureIfNeeded() {
        guard let key = navigation.consumePendingAboutDisclosure() else { return }
        switch key {
        case "diagnostics":
            isDiagnosticsExpanded = true
        case "artifacts":
            isArtifactsExpanded = true
        case "reset":
            isResetExpanded = true
        default:
            break
        }
    }

    private var formattedBundleVersion: String {
        let shortVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        if let shortVersion, !shortVersion.isEmpty {
            return "v\(shortVersion)"
        }
        return "v0.1.0"
    }

    private func triggerReconnectAndRefresh() {
        store.handleSystemWake()
        store.refreshSnapshot()

        refreshResetTask?.cancel()
        if !reduceMotion {
            withAnimation(.spring(response: 0.42, dampingFraction: 0.72)) {
                refreshRotationDegrees += 360
            }
        }
        withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
            isRefreshedState = true
        }

        refreshResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_400_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : VigilSettingsMotion.stateChange) {
                isRefreshedState = false
            }
        }
    }

    private func triggerBuildDiagnosticPreview() {
        guard !isBuildingDiagnosticPreview else { return }
        isBuildingDiagnosticPreview = true

        let appVersion = formattedBundleVersion
        let daemonConnected = store.isConnected
        let workspaceCount = store.workspaces.count
        let sessionCount = store.activeSessionCount

        Task.detached(priority: .userInitiated) {
            let preview = DiagnosticBundleExporter.buildPreview(
                appVersion: appVersion,
                daemonConnected: daemonConnected,
                workspaceCount: workspaceCount,
                sessionCount: sessionCount
            )
            await MainActor.run {
                isBuildingDiagnosticPreview = false
                diagnosticPreview = preview
            }
        }
    }
}

private struct DiagnosticBundlePreviewSheet: View {
    let preview: DiagnosticBundlePreview
    let store: PulseStore

    @Environment(\.dismiss) private var dismiss
    @State private var savedStatusText: String?
    @State private var saveErrorText: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("脱敏诊断包预览")
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(VigilSettingsTheme.cardTitle)

                Text(
                    "最近 \(preview.windowMinutes) 分钟 · \(preview.entryCount) 条追踪事件 · 已脱敏 \(preview.redactedFieldCount) 处敏感信息"
                )
                .font(VigilSettingsTypography.body)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.pageSubtitle)
            }

            HStack(spacing: 8) {
                Image(systemName: "lock.shield")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(PulsePalette.emerald)
                Text("仅保存在本机，不会自动上传；路径用户名、密钥 Token 与命令/对话正文均已脱敏。")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(PulsePalette.emerald.opacity(0.24), lineWidth: 1)
                    )
            )

            ScrollView([.vertical, .horizontal]) {
                Text(preview.redactedJSON)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(Color.white.opacity(0.86))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.codeSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                    )
            )

            if let savedStatusText {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.emerald)
                    Text(savedStatusText)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.emerald)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            } else if let saveErrorText {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.coral)
                    Text(saveErrorText)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.coral)
                        .lineLimit(2)
                }
            }

            HStack(spacing: 8) {
                VigilActionButton(title: "关闭", tone: .neutral) {
                    dismiss()
                }

                Spacer(minLength: 0)

                VigilActionButton(
                    title: "复制摘要",
                    icon: "doc.on.doc",
                    tone: .neutral
                ) {
                    store.copyToClipboard(preview.issueBodySummary, toast: "诊断摘要已复制")
                }

                VigilActionButton(
                    title: "保存并定位文件",
                    icon: "square.and.arrow.down",
                    tone: .neutral
                ) {
                    saveAndRevealBundle()
                }

                VigilActionButton(
                    title: "去 GitHub 提 Issue",
                    icon: "arrow.up.right.square",
                    tone: .accent
                ) {
                    let url = DiagnosticBundleExporter.buildGitHubIssueURL(for: preview)
                    NSWorkspace.shared.open(url)
                }
            }
        }
        .padding(20)
        .frame(width: 680, height: 520)
        .background(VigilSettingsTheme.contentBackground)
    }

    private func saveAndRevealBundle() {
        do {
            let savedURL = try DiagnosticBundleExporter.saveBundle(preview)
            saveErrorText = nil
            savedStatusText = "已保存：\(savedURL.lastPathComponent)"
            NSWorkspace.shared.activateFileViewerSelecting([savedURL])
        } catch {
            savedStatusText = nil
            saveErrorText = "保存失败：\(error.localizedDescription)"
        }
    }
}

/// 左侧紧凑工具清单单行（44pt 高）：独立管理悬停态，无 hover 动画风暴，左右点击区域严格分离零嵌套 Button。
private struct AgentRosterRowView: View {
    let sourceId: String
    let title: String
    let isDetected: Bool
    let isSelected: Bool
    let isFocused: Bool
    let isBottomEdgeRow: Bool
    let isMonitoringEnabled: Bool
    let usageText: String
    let hasTokens: Bool
    let statusHintText: String?
    let statusDotColor: Color?
    let statusTextColor: Color
    let onSelect: () -> Void
    let onToggleMonitoring: (Bool) -> Void

    @State private var isHovered = false

    private var rowBackgroundColor: Color {
        if isFocused {
            return PulsePalette.sky.opacity(0.08)
        }
        if isSelected {
            return Color.white.opacity(0.065)
        }
        if isHovered {
            return Color.white.opacity(0.03)
        }
        return Color.clear
    }

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Button(action: onSelect) {
                HStack(alignment: .center, spacing: 8) {
                    Capsule(style: .continuous)
                        .fill(isSelected ? Color.white.opacity(0.88) : Color.clear)
                        .frame(width: 2.5, height: 18)

                    AgentLogoView(agentType: sourceId, isProcessing: false, size: 18)
                        .frame(width: 20, height: 20, alignment: .center)
                        .opacity(isDetected ? 1.0 : 0.48)

                    HStack(alignment: .center, spacing: 6) {
                        Text(title)
                            .font(isSelected ? VigilSettingsTypography.rowTitleStrong : VigilSettingsTypography.rowTitle)
                            .foregroundStyle(
                                !isDetected
                                    ? VigilSettingsTheme.metaText
                                    : (isSelected ? VigilSettingsTheme.pageTitle : VigilSettingsTheme.rowTitleMuted)
                            )
                            .lineLimit(1)
                            .truncationMode(.tail)

                        if let statusHintText {
                            HStack(spacing: 4) {
                                if let statusDotColor {
                                    Circle()
                                        .fill(statusDotColor)
                                        .frame(width: 5, height: 5)
                                }
                                Text(statusHintText)
                                    .font(VigilSettingsTypography.captionMedium)
                                    .monospacedDigit()
                                    .foregroundStyle(statusTextColor)
                                    .lineLimit(1)
                            }
                            .fixedSize(horizontal: true, vertical: false)
                        }
                    }

                    Spacer(minLength: 4)

                    Text(usageText)
                        .font(VigilSettingsTypography.codeMedium)
                        .monospacedDigit()
                        .foregroundStyle(
                            hasTokens
                                ? (isSelected ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.bodyEmphasis)
                                : (usageText == "—" ? Color.white.opacity(0.24) : VigilSettingsTheme.metaText)
                        )
                        .lineLimit(1)
                        .frame(width: 56, alignment: .trailing)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            VigilAnimatedToggle(
                isOn: isMonitoringEnabled,
                accessibilityTitle: "监听 \(title)",
                size: .compact,
                onToggle: onToggleMonitoring
            )
            .frame(width: 32, alignment: .trailing)
        }
        .padding(.leading, 8)
        .padding(.trailing, 12)
        .frame(height: AgentFleetWorkbenchPolicy.rosterRowHeight)
        .background {
            if isBottomEdgeRow {
                UnevenRoundedRectangle(
                    topLeadingRadius: 0,
                    bottomLeadingRadius: VigilSettingsRadius.card,
                    bottomTrailingRadius: 0,
                    topTrailingRadius: 0,
                    style: .continuous
                )
                .fill(rowBackgroundColor)
            } else {
                rowBackgroundColor
            }
        }
        .overlay(alignment: .top) {
            if isSelected {
                Rectangle()
                    .fill(Color.white.opacity(0.06))
                    .frame(height: 1)
            }
        }
        .onHover { hovering in
            if isHovered != hovering {
                isHovered = hovering
            }
        }
        .onDisappear {
            if isHovered {
                isHovered = false
            }
        }
    }
}

/// 右侧详情区规范文件按钮：打开对应 Agent 的全局 AGENTS.md / CLAUDE.md / copilot-instructions.md。
private struct MascotInstructionFileButton: View {
    let spec: AgentInstructionFileSpec

    @State private var isHovered = false
    @State private var existsOnDisk: Bool

    init(spec: AgentInstructionFileSpec) {
        self.spec = spec
        self._existsOnDisk = State(initialValue: spec.exists)
    }

    private var tooltipText: String {
        if existsOnDisk {
            return "打开 \(spec.displayPath)（右键可在 Finder 显示）"
        }
        return "尚未创建 \(spec.displayPath)，点击新建并打开"
    }

    var body: some View {
        Button {
            _ = AgentInstructionFileResolver.openInstructionFile(spec)
            AgentInstructionFileSpecCache.invalidate(sourceId: spec.sourceId)
            existsOnDisk = FileManager.default.fileExists(atPath: spec.fileURL.path)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: existsOnDisk ? "doc.text" : "doc.badge.plus")
                    .font(VigilSettingsTypography.captionStrong)
                Text(existsOnDisk ? "打开 \(spec.shortLabel)" : "新建 \(spec.shortLabel)")
                    .font(VigilSettingsTypography.codeMedium)
                    .lineLimit(1)
            }
            .foregroundStyle(
                Color.white.opacity(
                    isHovered ? 0.94 : (existsOnDisk ? 0.72 : 0.56)
                )
            )
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(
                        Color.white.opacity(
                            isHovered ? 0.10 : (existsOnDisk ? 0.045 : 0.028)
                        )
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .stroke(
                                Color.white.opacity(
                                    isHovered ? 0.22 : (existsOnDisk ? 0.10 : 0.08)
                                ),
                                lineWidth: 1
                            )
                    )
            )
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onChange(of: spec) { _, newSpec in
            existsOnDisk = newSpec.exists
        }
        .onHover { hovering in
            if isHovered != hovering {
                isHovered = hovering
            }
        }
        .onDisappear {
            if isHovered {
                isHovered = false
            }
        }
        .contextMenu {
            Button(existsOnDisk ? "打开 \(spec.fileURL.lastPathComponent)" : "新建并打开 \(spec.fileURL.lastPathComponent)") {
                _ = AgentInstructionFileResolver.openInstructionFile(spec)
                AgentInstructionFileSpecCache.invalidate(sourceId: spec.sourceId)
                existsOnDisk = FileManager.default.fileExists(atPath: spec.fileURL.path)
            }
            if let secondaryURL = spec.secondaryFileURL {
                Button("打开 Vigil 效率规则（\(secondaryURL.lastPathComponent)）") {
                    AgentInstructionFileResolver.openFileURL(secondaryURL)
                }
            }
            Divider()
            Button("在 Finder 中显示") {
                AgentInstructionFileResolver.revealInFinder(spec)
            }
            Button("复制路径（\(spec.displayPath)）") {
                AgentInstructionFileResolver.copyPathToPasteboard(spec)
            }
        }
        .help(tooltipText)
    }
}

/// 底部克制 Hook 微按钮（22pt 高）：已挂载时采用中性细描边 + 极小绿点，避免与开关双绿夹击。
private struct CompactHookActionChip: View {
    let isInstalled: Bool
    let isInFlight: Bool
    var isDrifted: Bool = false
    var configPath: String? = nil
    var isConfirmingUninstall: Bool = false
    var onRequestUninstallConfirm: (() -> Void)? = nil
    var onCancelUninstallConfirm: (() -> Void)? = nil
    let action: () -> Void

    @State private var isHovered = false

    private var chipFillColor: Color {
        if isInstalled {
            return isHovered ? PulsePalette.coral.opacity(0.10) : Color.white.opacity(0.045)
        }
        if isDrifted {
            return PulsePalette.amber.opacity(isHovered ? 0.18 : 0.10)
        }
        return PulsePalette.sky.opacity(isHovered ? 0.16 : 0.10)
    }

    private var chipBorderColor: Color {
        if isInstalled {
            return isHovered ? PulsePalette.coral.opacity(0.28) : Color.white.opacity(0.10)
        }
        if isDrifted {
            return PulsePalette.amber.opacity(isHovered ? 0.45 : 0.30)
        }
        return PulsePalette.sky.opacity(isHovered ? 0.36 : 0.24)
    }

    var body: some View {
        if isInstalled && isConfirmingUninstall && !isInFlight {
            HStack(spacing: 6) {
                Text("确认移除？")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(PulsePalette.coral.opacity(0.92))

                Button(action: action) {
                    Text("移除")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.coral)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(PulsePalette.coral.opacity(0.16))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(PulsePalette.coral.opacity(0.38), lineWidth: 1)
                                )
                        )
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()

                Button {
                    onCancelUninstallConfirm?()
                } label: {
                    Text("取消")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(Color.white.opacity(0.76))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.06))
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
            .fixedSize(horizontal: true, vertical: false)
            .help(hookHelpText)
        } else {
            Button {
                if isInstalled, !isInFlight, let onRequestUninstallConfirm {
                    onRequestUninstallConfirm()
                } else {
                    action()
                }
            } label: {
                HStack(spacing: 5) {
                    if isInFlight {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(Color.white.opacity(0.66))
                        Text("处理中…")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(Color.white.opacity(0.72))
                    } else if isInstalled {
                        Circle()
                            .fill(isHovered ? PulsePalette.coral.opacity(0.88) : PulsePalette.emerald.opacity(0.85))
                            .frame(width: 5, height: 5)
                        Text(isHovered ? "移除 Hook" : "已安装 Hook")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(isHovered ? PulsePalette.coral.opacity(0.92) : Color.white.opacity(0.72))
                    } else if isDrifted {
                        Image(systemName: "arrow.counterclockwise")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(PulsePalette.amber)
                        Text("恢复 Hook")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(PulsePalette.amber)
                    } else {
                        Image(systemName: "link")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(PulsePalette.sky.opacity(0.88))
                        Text("安装 Hook")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(PulsePalette.sky.opacity(0.92))
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(chipFillColor)
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .stroke(chipBorderColor, lineWidth: 1)
                        )
                )
                .fixedSize(horizontal: true, vertical: false)
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .disabled(isInFlight)
            .opacity(isInFlight ? 0.55 : 1.0)
            .onHover { hovering in
                if isHovered != hovering {
                    isHovered = hovering
                }
            }
            .onDisappear {
                if isHovered {
                    isHovered = false
                }
            }
            .help(hookHelpText)
        }
    }

    private var hookHelpText: String {
        let target = configPath ?? "本机 Hook 配置文件"
        if isInstalled {
            return "点击从 \(target) 移除 Vigil Hook，不影响你原有的配置。"
        }
        if isDrifted {
            return "原已开启的 Hook 似乎被外部配置移除，点击恢复到 \(target)（不影响原有配置）。"
        }
        return "点击将 Vigil Hook 安装到 \(target)，不影响你原有的设置与插件，可随时移除。"
    }
}
