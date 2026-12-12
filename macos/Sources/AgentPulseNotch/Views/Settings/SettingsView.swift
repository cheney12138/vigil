import SwiftUI

// ============================================================================
// SettingsView — Vigil 左右分栏设置主视图与 6 大分类面板
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)` 与 `.compositingGroup()`；
// 2. 标题上方无英文 eyebrow/kicker 标签，无渐变文字，无 emoji 图标，无嵌套卡片；
// 3. 所有交互与切页动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum HarnessWorkshopSubtab: String, CaseIterable, Identifiable, Sendable {
    case strategies
    case costAudit
    case experience
    case activeRules

    static var allCases: [HarnessWorkshopSubtab] {
        [.strategies, .experience, .activeRules]
    }

    var id: String { rawValue }

    var title: String {
        switch self {
        case .strategies: return "效率策略"
        case .costAudit: return "耗能解剖"
        case .experience: return "经验沉淀"
        case .activeRules: return "已启用与审计"
        }
    }
}

enum DataSourcesSubtab: String, CaseIterable, Identifiable, Sendable {
    case agents
    case models

    var id: String { rawValue }

    var title: String {
        switch self {
        case .agents: return "AI 工具接入"
        case .models: return "外部模型"
        }
    }
}

struct SettingsRoute: Equatable, Sendable {
    var tab: SettingsTab
    var dataSourcesSubtab: DataSourcesSubtab
    var workshopSubtab: HarnessWorkshopSubtab
    var rulesSubtab: ApprovalRulesSubtab

    var displayLabel: String {
        switch tab {
        case .rulesAndAudit:
            return "\(tab.title) · \(rulesSubtab.title)"
        case .dataSources:
            return "\(tab.title) · \(dataSourcesSubtab.title)"
        case .assets:
            return "\(tab.title) · \(workshopSubtab.title)"
        default:
            return tab.title
        }
    }
}

@MainActor
@Observable
final class SettingsNavigationModel {
    static let aiUsageAuditAnchorId = "vigil-ai-usage-audit"

    private static let maxHistoryDepth = 40
    private static var pendingWorkshopSubtab: HarnessWorkshopSubtab?
    private static var pendingDataSourcesSubtab: DataSourcesSubtab?
    private static var pendingScrollTargetId: String?
    private static var pendingPolicyRuleDraftRequest: PolicyRulePrefillDraft?
    private static var pendingAiUsageAuditHighlight: Bool = false

    static func requestPendingWorkshopSubtab(_ subtab: HarnessWorkshopSubtab?) {
        pendingWorkshopSubtab = subtab
    }

    static func consumePendingWorkshopSubtab() -> HarnessWorkshopSubtab? {
        defer { pendingWorkshopSubtab = nil }
        return pendingWorkshopSubtab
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

    static func requestPendingAiUsageAuditHighlight() {
        pendingAiUsageAuditHighlight = true
    }

    static func consumePendingAiUsageAuditHighlight() -> Bool {
        defer { pendingAiUsageAuditHighlight = false }
        return pendingAiUsageAuditHighlight
    }

    var selectedTab: SettingsTab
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
    var pendingPolicyRuleDraft: PolicyRulePrefillDraft?
    var pendingInspectPolicyArtifact: ManagedArtifactItem?
    var policyRuleHandoffNonce: Int = 0

    private(set) var backStack: [SettingsRoute] = []
    private(set) var forwardStack: [SettingsRoute] = []

    var currentRoute: SettingsRoute {
        SettingsRoute(
            tab: selectedTab,
            dataSourcesSubtab: dataSourcesSubtab,
            workshopSubtab: workshopSubtab,
            rulesSubtab: rulesSubtab
        )
    }

    var canGoBack: Bool { !backStack.isEmpty }
    var canGoForward: Bool { !forwardStack.isEmpty }
    var previousRouteLabel: String? { backStack.last?.displayLabel }
    var nextRouteLabel: String? { forwardStack.last?.displayLabel }

    init(
        initialTab: SettingsTab = .islandScreen,
        initialDataSourcesSubtab: DataSourcesSubtab = .agents,
        initialWorkshopSubtab: HarnessWorkshopSubtab = .strategies,
        initialRulesSubtab: ApprovalRulesSubtab = .vigilPreGate
    ) {
        self.selectedTab = initialTab
        self.dataSourcesSubtab = initialDataSourcesSubtab
        self.workshopSubtab = initialWorkshopSubtab
        self.rulesSubtab = initialRulesSubtab
    }

    private func pushHistoryIfChanged(from previous: SettingsRoute) {
        guard previous != currentRoute else { return }
        if backStack.last != previous {
            backStack.append(previous)
            if backStack.count > Self.maxHistoryDepth {
                backStack.removeFirst(backStack.count - Self.maxHistoryDepth)
            }
        }
        forwardStack.removeAll()
    }

    func requestScroll(to targetId: String) {
        scrollTargetId = targetId
        scrollTargetNonce &+= 1
    }

    func navigate(
        to tab: SettingsTab,
        workshopSubtab: HarnessWorkshopSubtab? = nil,
        scrollToTop: Bool = true
    ) {
        let previous = currentRoute
        selectedTab = tab
        if let workshopSubtab {
            self.workshopSubtab = workshopSubtab
        }
        focusedPlaybookId = nil
        focusedSourceId = nil
        pushHistoryIfChanged(from: previous)
        if scrollToTop {
            requestScroll(to: "settingsTopAnchor")
        }
    }

    func selectDataSourcesSubtab(_ subtab: DataSourcesSubtab) {
        let previous = currentRoute
        dataSourcesSubtab = subtab
        if subtab != .agents {
            focusedSourceId = nil
        }
        pushHistoryIfChanged(from: previous)
    }

    func selectWorkshopSubtab(_ subtab: HarnessWorkshopSubtab) {
        let previous = currentRoute
        workshopSubtab = subtab
        if subtab != .strategies {
            focusedPlaybookId = nil
        }
        pushHistoryIfChanged(from: previous)
    }

    func selectRulesSubtab(_ subtab: ApprovalRulesSubtab) {
        let previous = currentRoute
        rulesSubtab = subtab
        pushHistoryIfChanged(from: previous)
    }

    func openPolicyRuleDraft(_ draft: PolicyRulePrefillDraft) {
        let previous = currentRoute
        selectedTab = .rulesAndAudit
        rulesSubtab = .vigilPreGate
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = draft
        pendingInspectPolicyArtifact = nil
        policyRuleHandoffNonce &+= 1
        pushHistoryIfChanged(from: previous)
        requestScroll(to: "vigil-add-rule-form")
    }

    func inspectPolicyGuardArtifact(_ item: ManagedArtifactItem) {
        let previous = currentRoute
        selectedTab = .rulesAndAudit
        rulesSubtab = .vigilPreGate
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = item
        policyRuleHandoffNonce &+= 1
        pushHistoryIfChanged(from: previous)
        requestScroll(to: "user-rules-section")
    }

    func consumePendingPolicyRuleDraft() -> PolicyRulePrefillDraft? {
        defer { pendingPolicyRuleDraft = nil }
        return pendingPolicyRuleDraft
    }

    func consumePendingInspectPolicyArtifact() -> ManagedArtifactItem? {
        defer { pendingInspectPolicyArtifact = nil }
        return pendingInspectPolicyArtifact
    }

    func focusPlaybook(_ playbookId: String?) {
        let previous = currentRoute
        selectedTab = .assets
        workshopSubtab = .strategies
        focusedSourceId = nil
        focusedPlaybookId = playbookId
        focusedPlaybookNonce &+= 1
        pushHistoryIfChanged(from: previous)
        if let id = playbookId, !id.isEmpty {
            requestScroll(to: "playbook-\(id)")
        } else {
            requestScroll(to: "settingsTopAnchor")
        }
    }

    func openExperienceDistill() {
        let previous = currentRoute
        selectedTab = .assets
        focusedPlaybookId = nil
        focusedSourceId = nil
        workshopSubtab = .experience
        pushHistoryIfChanged(from: previous)
        requestScroll(to: "settingsTopAnchor")
    }

    func openAiUsageAudit() {
        let previous = currentRoute
        selectedTab = .dataSources
        dataSourcesSubtab = .models
        focusedPlaybookId = nil
        focusedSourceId = nil
        highlightedAiUsageAuditNonce &+= 1
        pushHistoryIfChanged(from: previous)
        requestScroll(to: Self.aiUsageAuditAnchorId)
    }

    func focusAgentSource(_ sourceId: String?) {
        let previous = currentRoute
        selectedTab = .dataSources
        dataSourcesSubtab = .agents
        focusedPlaybookId = nil
        focusedSourceId = sourceId
        focusedSourceNonce &+= 1
        pushHistoryIfChanged(from: previous)
        if let id = sourceId, !id.isEmpty {
            requestScroll(to: "agent-source-\(id)")
        } else {
            requestScroll(to: "settingsTopAnchor")
        }
    }

    func goBack() {
        guard let target = backStack.popLast() else { return }
        let previous = currentRoute
        if forwardStack.last != previous {
            forwardStack.append(previous)
            if forwardStack.count > Self.maxHistoryDepth {
                forwardStack.removeFirst(forwardStack.count - Self.maxHistoryDepth)
            }
        }
        applyRoute(target)
        requestScroll(to: "settingsTopAnchor")
    }

    func goForward() {
        guard let target = forwardStack.popLast() else { return }
        let previous = currentRoute
        if backStack.last != previous {
            backStack.append(previous)
            if backStack.count > Self.maxHistoryDepth {
                backStack.removeFirst(backStack.count - Self.maxHistoryDepth)
            }
        }
        applyRoute(target)
        requestScroll(to: "settingsTopAnchor")
    }

    private func applyRoute(_ route: SettingsRoute) {
        selectedTab = route.tab
        dataSourcesSubtab = route.dataSourcesSubtab
        workshopSubtab = route.workshopSubtab
        rulesSubtab = route.rulesSubtab
        focusedPlaybookId = nil
        focusedSourceId = nil
        pendingPolicyRuleDraft = nil
        pendingInspectPolicyArtifact = nil
    }

    func applyTourRoute(_ route: SettingsRoute, scrollTo targetId: String? = "settingsTopAnchor") {
        applyRoute(route)
        if let targetId, !targetId.isEmpty {
            requestScroll(to: targetId)
        }
    }
}

enum SettingsTab: String, CaseIterable, Identifiable, Sendable {
    case islandScreen
    case rulesAndAudit
    case assets
    case automation
    case dataSources
    case costAudit
    case about

    static let primaryTabs: [SettingsTab] = [
        .islandScreen,
        .rulesAndAudit,
        .assets,
        .automation,
        .dataSources,
        .costAudit,
    ]

    var id: String { rawValue }

    var title: String {
        switch self {
        case .islandScreen: return "灵动岛与提醒"
        case .rulesAndAudit: return "安全拦截"
        case .assets: return "经验资产库"
        case .automation: return "运行与守护"
        case .dataSources: return "AI 工具与模型"
        case .costAudit: return "省时防浪费"
        case .about: return "已装文件与卸载"
        }
    }

    var icon: String {
        switch self {
        case .islandScreen: return "macwindow.on.rectangle"
        case .rulesAndAudit: return "checkmark.shield"
        case .assets: return "sparkles.rectangle.stack"
        case .automation: return "bolt.shield"
        case .dataSources: return "cable.connector"
        case .costAudit: return "shield.checkered"
        case .about: return "info.circle"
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
    let tourController: SettingsTourController

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilEmbedInScrollView) private var embedInScrollView
    @Namespace private var sidebarNavNamespace

    @State private var hoveredTab: SettingsTab?
    @State private var scrollToTopNonce: Int = 0
    @State private var tourAnchors: [SettingsTourAnchorID: CGRect] = [:]

    init(
        store: PulseStore,
        accessibilityMonitor: AccessibilityTrustMonitor,
        loginItemModel: LoginItemStatusModel,
        navigation: SettingsNavigationModel,
        tourController: SettingsTourController? = nil
    ) {
        self.store = store
        self.accessibilityMonitor = accessibilityMonitor
        self.loginItemModel = loginItemModel
        self.navigation = navigation
        self.tourController = tourController ?? SettingsTourController()
    }

    init(
        store: PulseStore,
        accessibilityMonitor: AccessibilityTrustMonitor,
        loginItemModel: LoginItemStatusModel,
        initialTab: SettingsTab = .islandScreen,
        initialWorkshopSubtab: HarnessWorkshopSubtab = .strategies,
        tourController: SettingsTourController? = nil
    ) {
        self.init(
            store: store,
            accessibilityMonitor: accessibilityMonitor,
            loginItemModel: loginItemModel,
            navigation: SettingsNavigationModel(
                initialTab: initialTab,
                initialWorkshopSubtab: initialWorkshopSubtab
            ),
            tourController: tourController
        )
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            HStack(spacing: 0) {
                sidebar
                    .frame(width: 208)

                Rectangle()
                    .fill(VigilSettingsTheme.sectionDivider)
                    .frame(width: 1)

                contentPane
                    .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
                    .clipped()
                    .settingsTourAnchor(.contentViewport)
            }

            if embedInScrollView, let activeStep = tourController.activeStep {
                SettingsTourOverlay(
                    step: activeStep,
                    anchors: tourAnchors,
                    onSelectStep: { step in
                        tourController.jump(to: step, navigation: navigation)
                    },
                    onPrevious: {
                        tourController.goToPrevious(navigation: navigation)
                    },
                    onNext: {
                        tourController.goToNext(navigation: navigation)
                    },
                    onSkip: {
                        tourController.skip(navigation: navigation)
                    },
                    onReplayNotchGuide: {
                        tourController.complete(navigation: navigation)
                        store.replayOnboardingGuide()
                    }
                )
            }
        }
        .coordinateSpace(name: SettingsTourCoordinateSpace.name)
        .environment(\.vigilSettingsTourActive, tourController.isActive)
        .environment(\.vigilSettingsNavigation, navigation)
        .onPreferenceChange(SettingsTourAnchorsPreferenceKey.self) { nextAnchors in
            if SettingsTourPlacementEngine.anchorsDiffer(tourAnchors, nextAnchors) {
                tourAnchors = nextAnchors
            }
        }
        .onAppear {
            applyPendingWorkshopSubtabIfNeeded()
            applyPendingDataSourcesSubtabIfNeeded()
            applyPendingRulesDraftIfNeeded()
        }
        .onChange(of: navigation.selectedTab) { _, nextTab in
            if nextTab == .assets {
                applyPendingWorkshopSubtabIfNeeded()
            } else if nextTab == .dataSources {
                applyPendingDataSourcesSubtabIfNeeded()
            } else if nextTab == .rulesAndAudit {
                applyPendingRulesDraftIfNeeded()
            }
        }
        .onChange(of: tourController.activeStep) { _, newStep in
            guard let newStep, newStep.scrollTargetID != "settingsTopAnchor" else { return }
            let targetId = newStep.scrollTargetID
            DispatchQueue.main.async {
                guard tourController.activeStep == newStep else { return }
                navigation.requestScroll(to: targetId)
            }
        }
        .frame(minWidth: 840, minHeight: 580)
        .background(VigilSettingsTheme.contentBackground)
        .preferredColorScheme(.dark)
        .focusEffectDisabled()
    }

    private func applyPendingWorkshopSubtabIfNeeded() {
        guard navigation.selectedTab == .assets,
              let subtab = SettingsNavigationModel.consumePendingWorkshopSubtab() else {
            return
        }
        navigation.selectWorkshopSubtab(subtab)
    }

    private func applyPendingDataSourcesSubtabIfNeeded() {
        guard navigation.selectedTab == .dataSources else { return }
        if let subtab = SettingsNavigationModel.consumePendingDataSourcesSubtab() {
            navigation.selectDataSourcesSubtab(subtab)
        }
        if let targetId = SettingsNavigationModel.consumePendingScrollTarget() {
            navigation.requestScroll(to: targetId)
        }
        if SettingsNavigationModel.consumePendingAiUsageAuditHighlight() {
            navigation.highlightedAiUsageAuditNonce &+= 1
        }
    }

    private func applyPendingRulesDraftIfNeeded() {
        guard navigation.selectedTab == .rulesAndAudit,
              let draft = SettingsNavigationModel.consumePendingPolicyRuleDraftRequest() else {
            return
        }
        navigation.openPolicyRuleDraft(draft)
    }

    // MARK: - 左侧导航栏

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            // 为窗口左上角红黄绿交通灯留出 38pt 安全内边距
            VigilSidebarBrandHeader()
                .padding(.top, 40)
                .padding(.horizontal, 18)
                .padding(.bottom, 12)

            VStack(spacing: 4) {
                ForEach(SettingsTab.primaryTabs) { tab in
                    sidebarButton(for: tab)
                }

                Rectangle()
                    .fill(Color.white.opacity(0.07))
                    .frame(height: 1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)

                sidebarButton(for: .about)
            }
            .settingsTourAnchor(.sidebarNav)
            .padding(.horizontal, 10)

            Spacer(minLength: 16)

            VigilSidebarFooterView(
                store: store,
                reduceMotion: reduceMotion,
                onStartTour: {
                    tourController.start(navigation: navigation, resetCompletion: true)
                }
            )
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
        .background(VigilSettingsTheme.sidebarBackground)
    }

    private func sidebarButton(for tab: SettingsTab) -> some View {
        let isSelected = navigation.selectedTab == tab
        let isHovered = hoveredTab == tab
        let retroPendingCount = tab == .assets ? store.retrospectivePendingItemCount : 0
        let unreadCount = tab == .assets ? store.assetsPendingBadgeCount : 0
        let badgeLabel: String = {
            if retroPendingCount > 0 {
                return retroPendingCount > 99 ? "99+ 待审" : "\(retroPendingCount) 待审"
            }
            return unreadCount > 99 ? "99+ 新" : "\(unreadCount) 新"
        }()
        let badgeHelpText: String = {
            if retroPendingCount > 0 {
                return "「经验沉淀（项目深度复盘）」共有 \(retroPendingCount) 条待审建议，点击直达查看"
            }
            if unreadCount > 0 {
                return "「经验沉淀」新增 \(unreadCount) 条未读候选，点击直达查看"
            }
            return ""
        }()

        return Button {
            if navigation.selectedTab == tab {
                if tab == .assets && unreadCount > 0 && navigation.workshopSubtab != .experience {
                    navigation.selectWorkshopSubtab(.experience)
                } else {
                    scrollToTopNonce &+= 1
                }
            } else if tab == .assets && unreadCount > 0 {
                navigation.navigate(to: tab, workshopSubtab: .experience)
            } else {
                navigation.navigate(to: tab)
            }
        } label: {
            HStack(spacing: 0) {
                HStack(spacing: 10) {
                    if isSelected {
                        Capsule(style: .continuous)
                            .fill(PulsePalette.emerald)
                            .frame(width: 2.5, height: 14)
                    } else {
                        Color.clear
                            .frame(width: 2.5, height: 14)
                    }

                    Image(systemName: tab.icon)
                        .font(isSelected ? VigilSettingsTypography.rowTitleStrong : VigilSettingsTypography.rowTitle)
                        .foregroundStyle(
                            isSelected
                                ? VigilSettingsTheme.pageTitle
                                : Color.white.opacity(isHovered ? 0.80 : 0.56)
                        )
                        .frame(width: 18, alignment: .center)

                    Text(tab.title)
                        .font(isSelected ? VigilSettingsTypography.rowTitleStrong : VigilSettingsTypography.rowTitle)
                        .foregroundStyle(
                            isSelected
                                ? VigilSettingsTheme.pageTitle
                                : Color.white.opacity(isHovered ? 0.86 : 0.56)
                        )
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if unreadCount > 0 {
                    Text(badgeLabel)
                        .font(.system(size: 10, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.sky)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1.5)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.sky.opacity(isSelected ? 0.28 : 0.14))
                        )
                        .overlay(
                            Capsule(style: .continuous)
                                .strokeBorder(PulsePalette.sky.opacity(isSelected ? 0.42 : 0.22), lineWidth: 0.5)
                        )
                        .fixedSize()
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .help(badgeHelpText)
            .background {
                if isSelected {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.09))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(Color.white.opacity(0.14), lineWidth: 1)
                        )
                } else if isHovered {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.045))
                }
            }
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredTab = hovering ? tab : (hoveredTab == tab ? nil : hoveredTab)
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isHovered)
    }

    // MARK: - 右侧内容区

    private var paneTransition: AnyTransition {
        reduceMotion
            ? .opacity
            : .opacity.combined(with: .offset(y: 6))
    }

    @ViewBuilder
    private var contentPane: some View {
        let showHistoryBar = navigation.canGoBack || navigation.canGoForward
        let paneContent = VStack(alignment: .leading, spacing: 0) {
            switch navigation.selectedTab {
            case .islandScreen:
                IslandScreenSettingsTab(store: store)
            case .rulesAndAudit:
                RulesAndAuditView(
                    store: store,
                    navigation: navigation,
                    accessibilityMonitor: accessibilityMonitor
                )
            case .assets:
                HarnessWorkshopView(store: store, navigation: navigation)
            case .automation:
                AutomationSettingsTab(
                    store: store,
                    loginItemModel: loginItemModel,
                    navigation: navigation
                )
            case .dataSources:
                DataSourcesSettingsTab(store: store, navigation: navigation)
            case .costAudit:
                CostAuditView(store: store, navigation: navigation, showPageHeader: true)
            case .about:
                AboutSettingsTab(
                    store: store,
                    accessibilityMonitor: accessibilityMonitor,
                    navigation: navigation,
                    onStartTour: {
                        tourController.start(navigation: navigation, resetCompletion: true)
                    }
                )
            }
        }
        .padding(.horizontal, 28)
        .padding(.top, showHistoryBar ? 14 : 26)
        .padding(.bottom, 32)
        .frame(minWidth: 0, maxWidth: VigilSettingsTheme.contentMaxWidth, alignment: .leading)

        VStack(alignment: .leading, spacing: 0) {
            if showHistoryBar {
                historyNavigationBar
            }

            Group {
                if embedInScrollView {
                    ScrollViewReader { proxy in
                        ScrollView(.vertical, showsIndicators: true) {
                            VStack(alignment: .leading, spacing: 0) {
                                Color.clear
                                    .frame(height: 0)
                                    .id("settingsTopAnchor")

                                paneContent
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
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
                        .overlay(alignment: .topLeading) {
                            paneContent
                                .id(navigation.selectedTab)
                        }
                        .clipped()
                }
            }
        }
        .background(VigilSettingsTheme.contentBackground)
    }

    private var historyNavigationBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                SettingsHistoryNavButton(
                    systemImage: "chevron.left",
                    isEnabled: navigation.canGoBack,
                    accessibilityTitle: "返回上一页",
                    helpText: navigation.previousRouteLabel.map { "返回「\($0)」（⌘[）" } ?? "返回上一页（⌘[）"
                ) {
                    navigation.goBack()
                }
                .keyboardShortcut("[", modifiers: .command)

                SettingsHistoryNavButton(
                    systemImage: "chevron.right",
                    isEnabled: navigation.canGoForward,
                    accessibilityTitle: "前进下一页",
                    helpText: navigation.nextRouteLabel.map { "前进至「\($0)」（⌘]）" } ?? "前进下一页（⌘]）"
                ) {
                    navigation.goForward()
                }
                .keyboardShortcut("]", modifiers: .command)

                if let prevLabel = navigation.previousRouteLabel {
                    SettingsHistoryBackLabelButton(label: prevLabel) {
                        navigation.goBack()
                    }
                }

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 28)
            .padding(.top, 10)
            .padding(.bottom, 8)

            Rectangle()
                .fill(VigilSettingsTheme.sectionDivider)
                .frame(height: 1)
        }
        .background(VigilSettingsTheme.contentBackground)
    }
}

private struct SettingsHistoryNavButton: View {
    let systemImage: String
    let isEnabled: Bool
    let accessibilityTitle: String
    let helpText: String
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(Color.white.opacity(isHovered && isEnabled ? 0.94 : 0.78))
                .frame(width: 26, height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(isHovered && isEnabled ? 0.08 : 0.0))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(Color.white.opacity(isEnabled ? 0.10 : 0.06), lineWidth: 1)
                        )
                )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1.0 : 0.26)
        .help(helpText)
        .accessibilityLabel(accessibilityTitle)
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}

private struct SettingsHistoryBackLabelButton: View {
    let label: String
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Text("返回「\(label)」")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(isHovered ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowDescription)
                .lineLimit(1)
                .truncationMode(.tail)
                .padding(.horizontal, 4)
                .padding(.vertical, 3)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .help("返回「\(label)」（⌘[）")
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}

private struct VigilSidebarFooterView: View {
    let store: PulseStore
    let reduceMotion: Bool
    let onStartTour: () -> Void
    @State private var isHoveringTour = false
    @State private var isHoveringRepo = false
    @State private var isHoveringIssue = false

    private static let githubRepoURL = URL(string: "https://github.com/cheney12138/vigil")!
    private static let githubIssueURL = URL(string: "https://github.com/cheney12138/vigil/issues/new")!

    var body: some View {
        let shortVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"

        VStack(alignment: .leading, spacing: 8) {
            Button(action: onStartTour) {
                HStack(spacing: 7) {
                    Image(systemName: "map")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(isHoveringTour ? PulsePalette.sky : Color.white.opacity(0.62))
                    Text("新手导览")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(isHoveringTour ? Color.white.opacity(0.90) : Color.white.opacity(0.66))
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.white.opacity(isHoveringTour ? 0.06 : 0.028))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(
                                    isHoveringTour
                                        ? PulsePalette.sky.opacity(0.32)
                                        : Color.white.opacity(0.06),
                                    lineWidth: 1
                                )
                        )
                )
                .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                isHoveringTour = hovering
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isHoveringTour)
            .help("打开 10 步设置面板聚光灯导览")

            Rectangle()
                .fill(Color.white.opacity(0.07))
                .frame(height: 1)
                .padding(.bottom, 2)

            HStack(spacing: 8) {
                BreathingDot(
                    color: store.isConnected ? PulsePalette.emerald : PulsePalette.amber,
                    diameter: 6.5,
                    animated: !reduceMotion
                )

                Text(store.isConnected ? "Daemon 已连通" : "Daemon 重连中")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(Color.white.opacity(0.76))

                Spacer(minLength: 0)
            }

            HStack(spacing: 6) {
                Text("v\(shortVersion)")
                    .font(VigilSettingsTypography.code)
                    .monospacedDigit()
                    .foregroundStyle(Color.white.opacity(0.42))

                Spacer(minLength: 4)

                Button {
                    NSWorkspace.shared.open(Self.githubRepoURL)
                } label: {
                    Text("GitHub")
                        .font(VigilSettingsTypography.captionMedium)
                        .lineLimit(1)
                        .foregroundStyle(isHoveringRepo ? PulsePalette.sky : Color.white.opacity(0.48))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    isHoveringRepo = hovering
                }
                .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isHoveringRepo)
                .help("在浏览器打开 Vigil GitHub 开源仓库")

                Text("·")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(Color.white.opacity(0.24))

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
                    .foregroundStyle(isHoveringIssue ? PulsePalette.sky : Color.white.opacity(0.48))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    isHoveringIssue = hovering
                }
                .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isHoveringIssue)
                .help("前往 GitHub 提交问题或建议（cheney12138/vigil）")
            }
        }
    }
}

// MARK: - 页面头部模板

struct SettingsPageHeader<Banner: View>: View {
    let title: String
    let subtitle: String
    private let hasBanner: Bool
    @ViewBuilder let banner: () -> Banner

    init(
        title: String,
        subtitle: String,
        @ViewBuilder banner: @escaping () -> Banner
    ) {
        self.title = title
        self.subtitle = subtitle
        self.hasBanner = true
        self.banner = banner
    }

    fileprivate init(
        title: String,
        subtitle: String,
        hasBanner: Bool,
        @ViewBuilder banner: @escaping () -> Banner
    ) {
        self.title = title
        self.subtitle = subtitle
        self.hasBanner = hasBanner
        self.banner = banner
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title)
                .font(VigilSettingsTypography.pageTitle)
                .foregroundStyle(VigilSettingsTheme.pageTitle)

            Text(subtitle)
                .font(VigilSettingsTypography.pageSubtitle)
                .foregroundStyle(VigilSettingsTheme.pageSubtitle)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: VigilSettingsTheme.proseMaxWidth, alignment: .leading)
                .padding(.top, 6)
                .padding(.bottom, hasBanner ? 18 : 8)

            if hasBanner {
                banner()
                    .padding(.bottom, 4)
            }
        }
    }
}

extension SettingsPageHeader where Banner == EmptyView {
    init(title: String, subtitle: String) {
        self.init(title: title, subtitle: subtitle, hasBanner: false) {
            EmptyView()
        }
    }
}

// MARK: - Tab 1: 灵动岛与提醒

private struct IslandScreenSettingsTab: View {
    let store: PulseStore

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showPreviewToast = false
    @State private var previewResetTask: Task<Void, Never>?
    @AppStorage(VigilWindowPreferenceKeys.hideInFullscreen)
    private var hideInFullscreen: Bool = false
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

    var body: some View {
        SettingsPageHeader(
            title: "灵动岛与提醒",
            subtitle: "控制灵动岛的多屏停靠、悬停展开，以及完成微展、异常告警与提示音。"
        ) {
            IslandScreenSchematicBanner(
                placementMode: store.screenPlacementMode,
                hoverToExpandEnabled: store.hoverToExpandEnabled,
                hoverDelayPreset: store.hoverExpandDelayPreset,
                isPinned: store.isPinned
            )
        }

        VigilSettingsSection("多显示器停靠", isFirst: true) {
            VigilSettingsStackedRow(
                title: "屏幕停靠位置",
                description: "决定灵动岛在单屏或多屏连接时的顶部锚定屏幕。"
            ) {
                VigilSegmentedPicker(
                    options: ScreenPlacementMode.allCases,
                    selection: store.screenPlacementMode,
                    titleForOption: \.title
                ) { mode in
                    store.setScreenPlacementMode(mode)
                }
            } footer: {
                HStack(spacing: 6) {
                    Image(systemName: "info.circle")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.sky.opacity(0.85))
                    Text(store.screenPlacementMode.summary)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(2)
                }
                .padding(.top, 2)
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "外接屏自动避让菜单栏图标",
                description: "在无物理刘海的外接显示器顶部，自动避开系统或第三方菜单栏状态图标。"
            ) {
                VigilAnimatedToggle(
                    isOn: menuBarIconAvoidance,
                    accessibilityTitle: "外接屏自动避让菜单栏图标"
                ) { enabled in
                    menuBarIconAvoidance = enabled
                    store.notifyWindowPreferencesChanged()
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "全屏应用时自动隐藏灵动岛",
                description: "前台运行全屏应用时自动隐藏折叠态灵动岛；有待处理审批时会自动破例弹出。"
            ) {
                VigilAnimatedToggle(
                    isOn: hideInFullscreen,
                    accessibilityTitle: "全屏应用时自动隐藏灵动岛"
                ) { enabled in
                    hideInFullscreen = enabled
                    store.notifyWindowPreferencesChanged()
                }
            }
        }
        .id("tour-island-placement")
        .settingsTourAnchor(.islandPlacement)

        VigilSettingsSection("展开与交互方式") {
            VigilSettingsRow(
                title: "鼠标悬停自动展开",
                description: "将光标移入屏幕顶部灵动岛时自动滑开面板；关闭后仅在点击灵动岛时展开，避免操作顶部菜单栏时误触。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.hoverToExpandEnabled,
                    accessibilityTitle: "鼠标悬停自动展开"
                ) { enabled in
                    store.setHoverToExpandEnabled(enabled)
                }
            }

            VigilCollapsibleSubRow(isVisible: store.hoverToExpandEnabled) {
                VigilSettingsStackedRow(
                    title: "悬停触发灵敏度",
                    description: "光标在灵动岛内驻留多久后触发自动展开。"
                ) {
                    VigilSegmentedPicker(
                        options: HoverDelayPreset.allCases,
                        selection: store.hoverExpandDelayPreset,
                        titleForOption: \.title
                    ) { preset in
                        store.setHoverExpandDelayPreset(preset)
                    }
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "常驻钉住面板",
                description: "展开灵动岛后保持常驻显示，移开鼠标或点击其它窗口时不会自动收起，适合副屏持续监看。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.isPinned,
                    accessibilityTitle: "常驻钉住面板"
                ) { pinned in
                    store.setPinned(pinned, showFeedbackToast: false)
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "卡片显示会话 Token 消耗",
                description: "在灵动岛任务卡片状态栏展示当前会话的累计 Token 与估算费用；默认关闭以保持界面简洁。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.showSessionTokenUsage,
                    accessibilityTitle: "卡片显示会话 Token 消耗"
                ) { enabled in
                    store.setShowSessionTokenUsage(enabled)
                }
            }
        }

        VigilSettingsSection("顶部任务 Tab") {
            VigilSettingsStackedRow(
                title: "已完成任务留存时长",
                description: "已完成任务在顶栏继续留存的空闲时长；超时无新活动后自动退出顶栏，保持视野清爽。"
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
                title: "顶部常驻槽位上限",
                description: "控制顶栏最多同时保留的任务 Tab 槽位数；运行中或等待确认的任务永不裁剪，超限仅按最近活跃优先折叠已完成任务。"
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

            VigilSettingsRow(
                title: "清理已完成任务 Tab",
                description: store.hasClearableCompletedWorkspaces
                    ? "当前有 \(store.clearableCompletedWorkspaceCount) 个已完成任务可从顶栏一键清理；运行中或等待确认的任务不会受影响。"
                    : "当前顶栏暂无可清理的已完成任务；运行中或等待确认的任务不会被清理。"
            ) {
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
        }

        VigilSettingsSection("并行任务完成提示") {
            VigilSettingsRow(
                title: "完成时轻量微展提示",
                description: "多任务并行时，每当有后台任务跑完，灵动岛底部会轻量滑出一条结果简报并告知剩余在跑任务数，不打断当前打字。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.completionPeekEnabled,
                    accessibilityTitle: "完成时轻量微展提示"
                ) { enabled in
                    store.setCompletionPeekEnabled(enabled)
                }
            }

            VigilCollapsibleSubRow(isVisible: store.completionPeekEnabled) {
                VigilSettingsStackedRow(
                    title: "微展悬停停留时长",
                    description: "完成简报从灵动岛底部滑出后自动悬停展示的时间长度。"
                ) {
                    VigilActionButton(
                        title: showPreviewToast ? "已触发预览" : "预览微展",
                        icon: showPreviewToast ? "checkmark" : "play.fill",
                        tone: showPreviewToast ? .emerald : .accent
                    ) {
                        triggerPreview()
                    }
                } control: {
                    VigilSegmentedPicker(
                        options: PeekDurationPreset.allCases,
                        selection: store.completionPeekDurationPreset,
                        titleForOption: \.title
                    ) { preset in
                        store.setCompletionPeekDurationPreset(preset)
                    }
                } footer: {
                    if showPreviewToast {
                        HStack(spacing: 6) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(VigilSettingsTypography.captionStrong)
                            Text("已在屏幕顶部触发微展预览")
                                .font(VigilSettingsTypography.control)
                        }
                        .foregroundStyle(PulsePalette.emerald)
                        .transition(.opacity)
                    }
                }
            }
        }

        VigilSettingsSection("授权提醒") {
            VigilSettingsRow(
                title: "待确认授权自动弹开",
                description: "当后台会话需要确认终端命令、跨目录读写或回答问题时，立即展开灵动岛置顶展示确认卡；关闭后仅在收起态灵动岛亮灯提示，悬停或点击即可查看确认卡。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.autoExpandOnApproval,
                    accessibilityTitle: "待确认授权自动弹开"
                ) { enabled in
                    store.setAutoExpandOnApproval(enabled)
                }
            }
        }

        VigilSettingsSection("事件提示音与静音") {
            VigilSettingsRow(
                title: "启用克制事件提示音",
                description: "在待审批到达、任务完成与红线告警时播放轻柔系统提示音，支持锁屏自动静音与告警冷却。"
            ) {
                VigilAnimatedToggle(
                    isOn: soundEnabled,
                    accessibilityTitle: "启用克制事件提示音"
                ) { enabled in
                    soundEnabled = enabled
                }
            }

            VigilCollapsibleSubRow(isVisible: soundEnabled) {
                VigilSettingsRow(
                    title: "提示音量",
                    description: "控制事件提示音与试听的播放音量。"
                ) {
                    HStack(spacing: 8) {
                        Image(systemName: soundVolume <= 0.01 ? "speaker.slash" : "speaker.wave.2")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(Color.white.opacity(0.62))
                            .frame(width: 14)

                        Slider(value: $soundVolume, in: 0...1, step: 0.05)
                            .frame(width: 136)
                            .tint(PulsePalette.emerald)
                            .accessibilityLabel("提示音量")

                        Text("\(Int((soundVolume * 100).rounded()))%")
                            .font(VigilSettingsTypography.codeMedium)
                            .monospacedDigit()
                            .foregroundStyle(Color.white.opacity(0.72))
                            .frame(width: 36, alignment: .trailing)
                    }
                }

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "待审批 / 待回答",
                    description: "有新的权限确认或问答交互请求首次进入队列时提示（Glass）。"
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
                    description: "并行任务或工作波次完成弹出轻量微展时提示（Pop）。"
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
                    title: "红线告警",
                    description: "检测到红线停滞或严重异常告警时提示，自带 60 秒冷却防刷屏（Basso）。"
                ) {
                    HStack(spacing: 10) {
                        VigilSoundPreviewButton(event: .alert) {
                            VigilSoundManager.shared.preview(.alert)
                        }
                        VigilAnimatedToggle(
                            isOn: alertSoundEnabled,
                            accessibilityTitle: "红线告警提示音"
                        ) { enabled in
                            alertSoundEnabled = enabled
                        }
                    }
                }

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "锁屏 / 息屏自动静音",
                    description: "检测到屏幕锁定、屏保运行或显示器休眠时自动静默所有提示音。"
                ) {
                    VigilAnimatedToggle(
                        isOn: muteWhenAway,
                        accessibilityTitle: "锁屏或息屏自动静音"
                    ) { enabled in
                        muteWhenAway = enabled
                    }
                }

                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "本地提示音勿扰（23:00–08:00）",
                    description: "在 23:00 至次日 08:00 之间自动静音全部本地事件提示音。"
                ) {
                    VigilAnimatedToggle(
                        isOn: quietHoursEnabled,
                        accessibilityTitle: "本地提示音勿扰 23:00 到 08:00"
                    ) { enabled in
                        quietHoursEnabled = enabled
                    }
                }
            }
        }
        .onDisappear {
            previewResetTask?.cancel()
            previewResetTask = nil
        }
    }

    private func triggerPreview() {
        store.triggerCompletionPeekPreview()
        previewResetTask?.cancel()
        withAnimation(
            reduceMotion
                ? .easeOut(duration: 0.14)
                : .spring(response: 0.25, dampingFraction: 0.82)
        ) {
            showPreviewToast = true
        }
        previewResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? .easeOut(duration: 0.14) : .easeOut(duration: 0.2)) {
                showPreviewToast = false
            }
        }
    }
}

private struct VigilSoundPreviewButton: View {
    let event: VigilSoundEvent
    let onPreview: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: onPreview) {
            Image(systemName: "speaker.wave.2")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(Color.white.opacity(isHovered ? 0.92 : 0.62))
                .frame(width: 26, height: 24)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.11 : 0.05))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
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
        .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}

// MARK: - Tab 2: 运行与守护

private struct AutomationSettingsTab: View {
    let store: PulseStore
    let loginItemModel: LoginItemStatusModel
    let navigation: SettingsNavigationModel

    var body: some View {
        SettingsPageHeader(
            title: "运行与守护",
            subtitle: "管理跨 Agent 协作软提醒、网络闪断自愈、开机自启与后台 Daemon 托管。"
        )

        VigilSettingsSection("运行时协作提醒", isFirst: true) {
            VigilSettingsRow(
                title: "跨 Agent 文件撞车与交付质检提醒",
                description: "默认关闭。开启后仅在检测到同项目并发修改同一文件，或重复触发本地历史已解报错时，通过 Hook 静默递送一条单行提醒；常规对话零注入、不破坏模型缓存。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.runtimeGuardrailHintsEnabled,
                    accessibilityTitle: "跨 Agent 文件撞车与交付质检提醒"
                ) { enabled in
                    store.setRuntimeGuardrailHintsEnabled(enabled)
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "审批规则、原生转发与审计账本已统一收口至「安全拦截」",
                description: "集中管理 Vigil 前置拦截、宿主原生弹窗转发策略与审批拦截审计记录。"
            ) {
                VigilActionButton(
                    title: "前往管理",
                    icon: "checkmark.shield",
                    tone: .accent
                ) {
                    navigation.navigate(to: .rulesAndAudit)
                }
            }
        }
        .settingsTourAnchor(.automationGuards)

        VigilSettingsSection("网络容错与自愈") {
            VigilSettingsRow(
                title: "网络闪断静默自动重试",
                description: "检测到 Antigravity 因网络波动中断或远端繁忙时，按 2.5s → 8s → 18s 指数退避自动触发重试，恢复连续运行超过 20s 后自动清零计数。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.autoRetryEnabled,
                    accessibilityTitle: "网络闪断静默自动重试"
                ) { enabled in
                    store.setAutoRetryEnabled(enabled, showFeedbackToast: false)
                }
            }

            VigilCollapsibleSubRow(isVisible: store.autoRetryEnabled) {
                VigilSettingsRow(
                    title: "单轮连续重试上限",
                    description: "达到上限仍未恢复时停止自动重试并提醒检查网络，避免无意义消耗调用额度。"
                ) {
                    VigilSegmentedPicker(
                        options: AutoRetryLimitPreset.allCases,
                        selection: store.autoRetryLimitPreset,
                        titleForOption: \.title,
                        expands: false
                    ) { preset in
                        store.setAutoRetryLimitPreset(preset)
                    }
                }
            }
        }

        RemoteNotifySettingsSection(store: store)

        VigilSettingsSection("系统启动") {
            VigilSettingsRow(
                title: "开机启动 Vigil 桌面界面（系统登录项）",
                description: "控制开机后自动打开灵动岛与菜单栏图标。"
            ) {
                VigilAnimatedToggle(
                    isOn: loginItemModel.isEnabled,
                    accessibilityTitle: "开机启动 Vigil 桌面界面（系统登录项）"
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
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.top, 2)
                }
            }
            .onAppear {
                loginItemModel.refresh()
            }
        }

        DaemonLifecycleSettingsSection(store: store)

        SoftwareUpdateSettingsSection()
    }
}

struct DaemonLifecycleSettingsSection: View {
    let store: PulseStore

    var body: some View {
        VigilSettingsSection("后台守护进程与开机保活") {
            HStack(alignment: .center, spacing: 18) {
                HStack(alignment: .center, spacing: 8) {
                    Circle()
                        .fill(store.isConnected ? PulsePalette.emerald : PulsePalette.amber)
                        .frame(width: 6, height: 6)

                    VStack(alignment: .leading, spacing: 4) {
                        Text("Vigil 后台守护进程")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .fixedSize(horizontal: false, vertical: true)

                        Text("\(store.isConnected ? "运行中" : "未连接") · \(store.daemonProbe.launchAgentInstalled ? "LaunchAgent 已开启" : "LaunchAgent 未开启")")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(alignment: .center, spacing: 8) {
                    VigilActionButton(
                        title: store.isConnected ? "重启守护进程" : "一键启动",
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
                .layoutPriority(1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "后台监听服务常驻与崩溃自拉起（写入 ~/Library/LaunchAgents）",
                description: "控制后台服务开机运行与异常 3 秒重启。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.daemonProbe.launchAgentInstalled,
                    accessibilityTitle: "后台监听服务常驻与崩溃自拉起",
                    isDisabled: !store.daemonProbe.canManageLocally || store.isDaemonActionInFlight
                ) { next in
                    store.setLaunchAgentEnabled(next)
                }
            }

            if let notice = store.lastDaemonActionNotice?.trimmingCharacters(in: .whitespacesAndNewlines),
               !notice.isEmpty {
                VigilSettingsDivider()

                Text(notice)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(Color.white.opacity(0.68))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .onAppear {
            store.refreshDaemonLifecycle()
        }
    }
}

private struct SoftwareUpdateSettingsSection: View {
    @State private var automaticallyChecksForUpdates: Bool = VigilUpdater.shared.automaticallyChecksForUpdates
    @State private var lastCheckDescription: String? = VigilUpdater.shared.lastCheckDescription

    private var shortVersion: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        if let version, !version.isEmpty {
            return version
        }
        return "0.1.0"
    }

    var body: some View {
        VigilSettingsSection("应用版本与自动更新") {
            VigilSettingsRow(
                title: "自动检查更新",
                description: "在后台定期检查 Vigil 新版本发布，并在发现更新时温和提醒。"
            ) {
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
                        ? "支持通过 Sparkle 校验签名并原地安装新版本。"
                        : "当前为离线开发构建；正式安装包启用自动更新。"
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
        .onAppear {
            automaticallyChecksForUpdates = VigilUpdater.shared.automaticallyChecksForUpdates
            lastCheckDescription = VigilUpdater.shared.lastCheckDescription
        }
    }
}

private struct RemoteNotifyChannelDraft: Equatable {
    var id: String
    var kind: String
    var name: String
    var enabled: Bool
    var webhookUrl: String
    var secret: String
    var isNew: Bool

    static func template(kind: String) -> RemoteNotifyChannelDraft {
        let resolvedKind: String
        let defaultName: String
        switch kind {
        case "wecom":
            resolvedKind = "wecom"
            defaultName = "企业微信机器人"
        case "dingtalk":
            resolvedKind = "dingtalk"
            defaultName = "钉钉机器人"
        default:
            resolvedKind = "feishu"
            defaultName = "飞书机器人"
        }
        return RemoteNotifyChannelDraft(
            id: UUID().uuidString,
            kind: resolvedKind,
            name: defaultName,
            enabled: true,
            webhookUrl: "",
            secret: "",
            isNew: true
        )
    }

    init(
        id: String,
        kind: String,
        name: String,
        enabled: Bool,
        webhookUrl: String,
        secret: String,
        isNew: Bool
    ) {
        self.id = id
        self.kind = kind
        self.name = name
        self.enabled = enabled
        self.webhookUrl = webhookUrl
        self.secret = secret
        self.isNew = isNew
    }

    init(from config: OutboundNotifyChannelConfig) {
        self.id = config.id
        self.kind = ["feishu", "wecom", "dingtalk"].contains(config.kind) ? config.kind : "feishu"
        self.name = config.name
        self.enabled = config.enabled
        self.webhookUrl = config.webhookUrl ?? ""
        self.secret = config.secret ?? ""
        self.isNew = false
    }

    func toConfig() -> OutboundNotifyChannelConfig {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallbackName: String
        switch kind {
        case "wecom": fallbackName = "企业微信机器人"
        case "dingtalk": fallbackName = "钉钉机器人"
        default: fallbackName = "飞书机器人"
        }
        let trimmedUrl = webhookUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSecret = secret.trimmingCharacters(in: .whitespacesAndNewlines)

        return OutboundNotifyChannelConfig(
            id: id,
            kind: kind,
            name: trimmedName.isEmpty ? fallbackName : trimmedName,
            enabled: enabled,
            webhookUrl: trimmedUrl.isEmpty ? nil : trimmedUrl,
            secret: kind == "wecom" ? nil : (trimmedSecret.isEmpty ? nil : trimmedSecret)
        )
    }
}

private struct RemoteNotifySettingsSection: View {
    private enum PendingTestTarget: Equatable {
        case all
        case channel(String)
    }

    let store: PulseStore

    @State private var draft: RemoteNotifyConfig
    @State private var channelEditorDraft: RemoteNotifyChannelDraft?
    @State private var revealSecretInEditor = false
    @State private var revealDingtalkStreamSecret = false
    @State private var dingtalkTargetUserIdsText: String
    @State private var pendingTestAfterSave: PendingTestTarget?
    @State private var isDingtalkAdvancedExpanded: Bool
    @State private var hasToggledDingtalkDisclosure = false

    private static let channelKindOrder = ["feishu", "wecom", "dingtalk"]
    private static let awayThresholdOptions = [180, 300, 600, 900]
    private static let awayGraceOptions = [0, 15, 30, 60]
    private static let activeGraceOptions = [30, 60, 90, 180]
    private static let waveDurationOptions = [60, 120, 300]
    private static let dingtalkTokenTtlOptions = [60, 120, 180, 300]

    init(store: PulseStore) {
        self.store = store
        self._draft = State(initialValue: store.remoteNotifyConfig)
        let initialStream = store.remoteNotifyConfig.resolvedDingtalkStream
        self._dingtalkTargetUserIdsText = State(
            initialValue: initialStream.targetUserIds.joined(separator: ", ")
        )
        self._isDingtalkAdvancedExpanded = State(
            initialValue: Self.shouldExpandDingtalkAdvanced(initialStream)
        )
    }

    private static func shouldExpandDingtalkAdvanced(_ stream: DingtalkStreamConfig) -> Bool {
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

    var body: some View {
        VigilSettingsSection("离桌值守与远程通知") {
            if hasUnsavedChanges {
                unsavedDraftReminderBanner()
                VigilSettingsDivider()
            }

            VigilSettingsRow(
                title: "启用远程出站值守通知",
                description: "离桌、锁屏或息屏时，将待审批、红灯卡死与长波次完成事件推送到外部 IM 通道。"
            ) {
                HStack(spacing: 10) {
                    VigilStatusBadge(title: presenceBadge.title, tint: presenceBadge.tint)
                    VigilAnimatedToggle(
                        isOn: draft.enabled,
                        accessibilityTitle: "启用远程出站值守通知"
                    ) { next in
                        updateConfig(enabled: next)
                    }
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "macOS 离桌系统通知",
                description: "默认关闭。开启后仅在离桌/锁屏时通过系统通知中心补发提醒（在桌时始终由灵动岛微展负责，不重复打扰）；点击横幅可直达对应宿主窗口与 Panel。"
            ) {
                VigilAnimatedToggle(
                    isOn: draft.macosLocalNotificationsEnabled,
                    accessibilityTitle: "macOS 本地系统通知"
                ) { next in
                    updateConfig(macosLocalNotificationsEnabled: next)
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "离桌空闲判定阈值",
                description: "连续无键鼠输入达到该时长后自动切换为「已离桌」，提前收窄远程提醒等待时间。"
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

            VigilSettingsStackedRow(
                title: "审批等待宽限期与长波次门槛",
                description: "在桌工作时先给足本地响应缓冲；已离桌或锁屏时缩短宽限，确保尽快转达远程通道。"
            ) {
                EmptyView()
            } control: {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 12) {
                        Text("离桌审批宽限")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .frame(width: 88, alignment: .leading)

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
                        Text("在桌审批宽限")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .frame(width: 88, alignment: .leading)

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
                        Text("长波次播报门槛")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .frame(width: 88, alignment: .leading)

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

            VigilSettingsRow(
                title: "远程推送勿扰时段",
                description: "在指定小时区间内静默远程出站通知，避免深夜打扰。"
            ) {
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
                VigilSettingsRow(
                    title: "勿扰起止时间",
                    description: "支持跨午夜区间（例如 23:00 至次日 08:00）。"
                ) {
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

            VigilSettingsStackedRow(
                title: "触发事件矩阵",
                description: "选择需要触发远程与系统通知的关键运行态势。"
            ) {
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
                        title: "长波次完成 / 失败",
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

            VigilSettingsDivider()

            VigilSettingsStackedRow(
                title: "出站通知渠道",
                description: "支持飞书、企业微信与钉钉自定义机器人，字段支持 ${ENV_VAR} 环境变量引用。"
            ) {
                Text("\(draft.channels.filter(\.enabled).count)/\(draft.channels.count) 已启用")
                    .font(VigilSettingsTypography.captionMedium)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
            } control: {
                VStack(alignment: .leading, spacing: 10) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(Self.channelKindOrder, id: \.self) { kind in
                                VigilActionButton(
                                    title: "添加\(Self.channelKindLabel(kind))",
                                    icon: "plus",
                                    tone: .neutral,
                                    compact: true
                                ) {
                                    revealSecretInEditor = false
                                    channelEditorDraft = RemoteNotifyChannelDraft.template(kind: kind)
                                }
                            }
                        }
                    }

                    if draft.channels.isEmpty {
                        Text("尚未配置远程出站通道，点击上方模板按钮即可添加。")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                    .fill(VigilSettingsTheme.insetSurface)
                            )
                    } else {
                        VStack(spacing: 6) {
                            ForEach(draft.channels) { channel in
                                channelRow(channel)
                            }
                        }
                    }

                    if channelEditorDraft != nil {
                        inlineChannelEditor
                    }
                }
            }

            VigilSettingsDivider()

            dingtalkStreamApprovalSection

            VigilSettingsDivider()

            if hasUnsavedChanges {
                unsavedDraftReminderBanner()
                VigilSettingsDivider()
            }

            VigilSettingsRow(
                title: hasUnsavedChanges ? "保存配置并测试连通性" : "配置与连通性测试",
                description: hasUnsavedChanges
                    ? "有未保存修改，点击下方「保存配置」后生效；直接点击「发送测试通知」会先自动保存。"
                    : "可随时发送一条测试通知验证各启用通道的可达性与延迟。"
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
                                            .foregroundStyle(VigilSettingsTheme.metaText)
                                    }

                                    Text("\(result.latencyMs)ms")
                                        .font(VigilSettingsTypography.code)
                                        .monospacedDigit()
                                        .foregroundStyle(VigilSettingsTheme.metaText)

                                    if let err = result.error, !err.isEmpty {
                                        Text(err)
                                            .font(VigilSettingsTypography.caption)
                                            .foregroundStyle(PulsePalette.coral)
                                            .lineLimit(1)
                                            .truncationMode(.tail)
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
        .onAppear {
            draft = store.remoteNotifyConfig
            let loadedStream = store.remoteNotifyConfig.resolvedDingtalkStream
            dingtalkTargetUserIdsText = loadedStream.targetUserIds.joined(separator: ", ")
            if !hasToggledDingtalkDisclosure {
                isDingtalkAdvancedExpanded = Self.shouldExpandDingtalkAdvanced(loadedStream)
            }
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
            if !hasToggledDingtalkDisclosure && Self.shouldExpandDingtalkAdvanced(nextStream) {
                isDingtalkAdvancedExpanded = true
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

    private func unsavedDraftReminderBanner() -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle.fill")
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(PulsePalette.amber)

            Text("有未保存修改，点击下方「保存配置」后生效")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(PulsePalette.amber.opacity(0.96))
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.10))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.32), lineWidth: 1)
                )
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

    private func channelRow(_ channel: OutboundNotifyChannelConfig) -> some View {
        HStack(alignment: .center, spacing: 10) {
            CompactSourceSwitch(
                isOn: channel.enabled,
                accessibilityTitle: "启用通知渠道 \(channel.name)"
            ) { nextEnabled in
                toggleChannelEnabled(id: channel.id, enabled: nextEnabled)
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(channel.name.isEmpty ? Self.channelKindLabel(channel.kind) : channel.name)
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    VigilSoftTag(title: Self.channelKindLabel(channel.kind))

                    if channel.secret?.isEmpty == false {
                        VigilSoftTag(title: "已配密钥", tint: PulsePalette.emerald)
                    }
                }

                Text(Self.channelSummary(channel))
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 4) {
                VigilActionButton(
                    title: "测试",
                    icon: "paperplane",
                    tone: .neutral,
                    compact: true
                ) {
                    triggerTestNotification(channelId: channel.id)
                }
                .disabled(store.notifyActionBusy)
                .opacity(store.notifyActionBusy ? 0.55 : 1.0)

                VigilGhostLinkButton(title: "编辑", icon: "pencil") {
                    revealSecretInEditor = false
                    channelEditorDraft = RemoteNotifyChannelDraft(from: channel)
                }

                VigilGhostLinkButton(title: "删除", icon: "trash", tint: PulsePalette.coral) {
                    removeChannel(id: channel.id)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(VigilSettingsTheme.rowDivider, lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private var inlineChannelEditor: some View {
        if let editor = channelEditorDraft {
            let kindBinding = Binding<String>(
                get: { channelEditorDraft?.kind ?? editor.kind },
                set: { nextKind in
                    channelEditorDraft?.kind = nextKind
                }
            )
            let nameBinding = Binding<String>(
                get: { channelEditorDraft?.name ?? "" },
                set: { channelEditorDraft?.name = $0 }
            )
            let webhookBinding = Binding<String>(
                get: { channelEditorDraft?.webhookUrl ?? "" },
                set: { channelEditorDraft?.webhookUrl = $0 }
            )
            let secretBinding = Binding<String>(
                get: { channelEditorDraft?.secret ?? "" },
                set: { channelEditorDraft?.secret = $0 }
            )

            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(editor.isNew ? "新增通知渠道" : "编辑通知渠道")
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.cardTitle)
                    Spacer(minLength: 0)
                }

                VigilSegmentedPicker(
                    options: Self.channelKindOrder,
                    selection: kindBinding.wrappedValue,
                    titleForOption: { Self.channelKindLabel($0) },
                    expands: false
                ) { nextKind in
                    kindBinding.wrappedValue = nextKind
                }

                channelFieldRow(label: "渠道名称") {
                    TextField("例如：值守飞书群", text: nameBinding)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(editorFieldBackground)
                }

                channelFieldRow(label: "Webhook URL") {
                    TextField("https://... 或 ${VIGIL_WEBHOOK_URL}", text: webhookBinding)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(editorFieldBackground)
                }

                if kindBinding.wrappedValue != "wecom" {
                    channelFieldRow(label: "加签密钥（可选）") {
                        HStack(spacing: 6) {
                            Group {
                                if revealSecretInEditor {
                                    TextField("支持 ${ENV_VAR}，已保存密钥以脱敏形式展示", text: secretBinding)
                                } else {
                                    SecureField("支持 ${ENV_VAR}，已保存密钥以脱敏形式展示", text: secretBinding)
                                }
                            }
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(editorFieldBackground)

                            secretRevealToggleButton
                        }
                    }
                }

                if kindBinding.wrappedValue == "feishu" {
                    Text("飞书接入：群设置 → 群机器人 → 添加自定义机器人，复制 Webhook 地址。安全设置选「自定义关键词」请填 Vigil，选「签名校验」则填写上方加签密钥。")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: false, vertical: true)
                } else if kindBinding.wrappedValue == "wecom" {
                    Text("企业微信接入：群右上角菜单 → 消息推送（原群机器人）→ 添加，复制完整 Webhook 地址（含 ?key=...）即可，无需加签密钥（单机器人上限 20 条/分钟）。")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: false, vertical: true)
                } else if kindBinding.wrappedValue == "dingtalk" {
                    Text("钉钉接入：群设置 → 智能群助手 → 添加自定义机器人，复制 Webhook 地址（含 ?access_token=...）。安全设置选「加签」请填 SEC 开头密钥，选「自定义关键词」填 Vigil（上限 20 条/分钟，超限限流 10 分钟）。")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Text("支持 ${ENV_VAR} 环境变量引用；已保存密钥由守护进程脱敏后下发，保存后生效。")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    VigilActionButton(title: "取消", tone: .neutral, compact: true) {
                        channelEditorDraft = nil
                    }
                    VigilActionButton(
                        title: editor.isNew ? "添加到列表" : "应用更改",
                        icon: "checkmark",
                        tone: .accent,
                        compact: true
                    ) {
                        commitChannelEditor()
                    }
                }
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(PulsePalette.sky.opacity(0.24), lineWidth: 1)
                    )
            )
        }
    }

    private var secretRevealToggleButton: some View {
        Button {
            revealSecretInEditor.toggle()
        } label: {
            Image(systemName: revealSecretInEditor ? "eye.slash" : "eye")
                .font(VigilSettingsTypography.control)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .frame(width: 28, height: 28)
                .background(editorFieldBackground)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    private var editorFieldBackground: some View {
        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
            .fill(Color.black.opacity(0.26))
            .overlay(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .stroke(Color.white.opacity(0.10), lineWidth: 1)
            )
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

        let disclosureExpandedBinding = Binding<Bool>(
            get: { isDingtalkAdvancedExpanded },
            set: { next in
                hasToggledDingtalkDisclosure = true
                isDingtalkAdvancedExpanded = next
            }
        )

        let hasCredentialsConfigured = Self.shouldExpandDingtalkAdvanced(stream)

        DisclosureGroup(isExpanded: disclosureExpandedBinding) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .center, spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("启用钉钉 Stream 长连接互动卡片")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                        Text("零公网端口，支持在手机钉钉点击「允许本次 / 拒绝 / 紧急刹车」并实时刷新卡片；严禁触发始终允许。")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    HStack(spacing: 8) {
                        if !stream.targetUserIds.isEmpty {
                            VigilSoftTag(title: "已绑 \(stream.targetUserIds.count) 人", tint: PulsePalette.emerald)
                        }
                        VigilAnimatedToggle(
                            isOn: stream.enabled,
                            accessibilityTitle: "启用钉钉 Stream 长连接互动卡片"
                        ) { next in
                            updateDingtalkStream { $0.enabled = next }
                            if next {
                                isDingtalkAdvancedExpanded = true
                            }
                        }
                    }
                }
                .padding(.top, 8)

                VStack(alignment: .leading, spacing: 10) {
                    channelFieldRow(label: "Client ID (AppKey)", labelWidth: 116) {
                        TextField("dingxxxxxxxxxxxx 或 ${DINGTALK_CLIENT_ID}", text: clientIdBinding)
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(editorFieldBackground)
                    }

                    channelFieldRow(label: "Client Secret", labelWidth: 116) {
                        HStack(spacing: 6) {
                            Group {
                                if revealDingtalkStreamSecret {
                                    TextField("支持 ${ENV_VAR}，已保存密钥以脱敏形式展示", text: clientSecretBinding)
                                } else {
                                    SecureField("支持 ${ENV_VAR}，已保存密钥以脱敏形式展示", text: clientSecretBinding)
                                }
                            }
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(editorFieldBackground)

                            Button {
                                revealDingtalkStreamSecret.toggle()
                            } label: {
                                Image(systemName: revealDingtalkStreamSecret ? "eye.slash" : "eye")
                                    .font(VigilSettingsTypography.control)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .frame(width: 28, height: 28)
                                    .background(editorFieldBackground)
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                        }
                    }

                    channelFieldRow(label: "卡片模板 ID", labelWidth: 116) {
                        TextField("xxxxxxxx.schema", text: cardTemplateIdBinding)
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(editorFieldBackground)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        channelFieldRow(label: "接收用户 Staff ID", labelWidth: 116) {
                            TextField("例如：manager01, user02（逗号分隔）", text: targetUserIdsBinding)
                                .textFieldStyle(.plain)
                                .font(VigilSettingsTypography.bodyCode)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(editorFieldBackground)
                        }

                        Text("开启并保存后，直接在手机钉钉给 Vigil 机器人发一句「绑定」即可自动填入，无需手抄。")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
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
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        Spacer(minLength: 8)

                        VigilAnimatedToggle(
                            isOn: !stream.allowHighRiskRemoteAllow,
                            accessibilityTitle: "高危不可逆操作仅允许远程拒绝（推荐）"
                        ) { rejectOnly in
                            updateDingtalkStream { $0.allowHighRiskRemoteAllow = !rejectOnly }
                        }
                    }

                    if stream.allowHighRiskRemoteAllow {
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(PulsePalette.amber)
                                .padding(.top, 1)
                            Text("风控提示：当前已允许在手机钉钉远程放行高危不可逆操作（仍严禁触发「始终允许」）。请确认仅向受信任的 Staff ID 推送卡片。")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(PulsePalette.amber.opacity(0.95))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(PulsePalette.amber.opacity(0.10))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(PulsePalette.amber.opacity(0.28), lineWidth: 1)
                                )
                        )
                    }

                    HStack(alignment: .center, spacing: 10) {
                        Text("卡片审批有效期")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .frame(width: 116, alignment: .leading)

                        VigilSegmentedPicker(
                            options: Self.dingtalkTokenTtlOptions,
                            selection: normalizedOption(stream.tokenTtlSec, in: Self.dingtalkTokenTtlOptions, fallback: 120),
                            titleForOption: { "\($0)s" },
                            expands: false
                        ) { ttl in
                            updateDingtalkStream { $0.tokenTtlSec = ttl }
                        }

                        Spacer(minLength: 8)

                        VigilActionButton(
                            title: "发送互动测试卡片",
                            icon: "paperplane",
                            tone: .neutral,
                            compact: true
                        ) {
                            triggerTestNotification(channelId: "dingtalk_stream")
                        }
                        .disabled(store.notifyActionBusy)
                        .opacity(store.notifyActionBusy ? 0.55 : 1.0)
                    }
                }
                .padding(12)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.insetSurface)
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(VigilSettingsTheme.rowDivider, lineWidth: 1)
                        )
                )
            }
        } label: {
            HStack(spacing: 8) {
                Text("高级：钉钉企业应用双向互动卡片")
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                if stream.enabled {
                    VigilSoftTag(title: "已启用", tint: PulsePalette.emerald)
                } else if hasCredentialsConfigured {
                    VigilSoftTag(title: "已填凭证", tint: PulsePalette.sky)
                }

                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .tint(Color.white.opacity(0.68))
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func channelFieldRow<Field: View>(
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
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(editorFieldBackground)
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
                                isOn ? PulsePalette.emerald.opacity(0.30) : VigilSettingsTheme.rowDivider,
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
        channels: [OutboundNotifyChannelConfig]? = nil,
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
            channels: channels ?? draft.channels,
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

    private func toggleChannelEnabled(id: String, enabled: Bool) {
        let updated = draft.channels.map { ch in
            guard ch.id == id else { return ch }
            return OutboundNotifyChannelConfig(
                id: ch.id,
                kind: ch.kind,
                name: ch.name,
                enabled: enabled,
                webhookUrl: ch.webhookUrl,
                secret: ch.secret
            )
        }
        updateConfig(channels: updated)
    }

    private func removeChannel(id: String) {
        if channelEditorDraft?.id == id {
            channelEditorDraft = nil
        }
        updateConfig(channels: draft.channels.filter { $0.id != id })
    }

    private func commitChannelEditor() {
        guard let editor = channelEditorDraft else { return }
        let nextChannel = editor.toConfig()
        var nextChannels = draft.channels
        if let idx = nextChannels.firstIndex(where: { $0.id == nextChannel.id }) {
            nextChannels[idx] = nextChannel
        } else {
            nextChannels.append(nextChannel)
        }
        updateConfig(channels: nextChannels)
        channelEditorDraft = nil
    }

    private func normalizedOption(_ current: Int, in options: [Int], fallback: Int) -> Int {
        if options.contains(current) { return current }
        return options.min(by: { abs($0 - current) < abs($1 - current) }) ?? fallback
    }

    private static func channelKindLabel(_ kind: String) -> String {
        switch kind {
        case "feishu": return "飞书"
        case "wecom": return "企业微信"
        case "dingtalk": return "钉钉"
        case "dingtalk_stream": return "钉钉互动卡片"
        default: return kind
        }
    }

    private static func channelSummary(_ channel: OutboundNotifyChannelConfig) -> String {
        if let url = channel.webhookUrl, !url.isEmpty {
            return url
        }
        return "未填写 Webhook URL"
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

private struct DataSourcesSettingsTab: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @AppStorage(VigilPreferenceKeys.claudeMascotVariant)
    private var claudeVariantRaw: String = ClaudeMascotVariant.auto.rawValue
    @AppStorage(VigilPreferenceKeys.piMascotVariant)
    private var piVariantRaw: String = PiMascotVariant.triColor.rawValue
    @AppStorage(VigilPreferenceKeys.dshMascotVariant)
    private var dshVariantRaw: String = DshMascotVariant.whale.rawValue
    @AppStorage(VigilPreferenceKeys.copilotMascotVariant)
    private var copilotVariantRaw: String = CopilotMascotVariant.auto.rawValue

    private var claudeVariant: ClaudeMascotVariant {
        ClaudeMascotVariant(rawValue: claudeVariantRaw) ?? .auto
    }

    private var piVariant: PiMascotVariant {
        PiMascotVariant(rawValue: piVariantRaw) ?? .triColor
    }

    private var dshVariant: DshMascotVariant {
        DshMascotVariant(rawValue: dshVariantRaw) ?? .whale
    }

    private var copilotVariant: CopilotMascotVariant {
        CopilotMascotVariant(rawValue: copilotVariantRaw) ?? .auto
    }

    private var pageSubtitle: String {
        switch navigation.dataSourcesSubtab {
        case .agents:
            return "统一管理 \(orderedAgentSources.count) 类 AI 编程工具的实时会话监听、审批 Hook 与全局规范文件入口。"
        case .models:
            return "自动发现本机已登录模型渠道，为「AI 解读」与「经验复核」指定模型或接入外部 API，修改后实时热生效。"
        }
    }

    var body: some View {
        SettingsPageHeader(
            title: "AI 工具与模型",
            subtitle: pageSubtitle
        )

        VigilSegmentedPicker(
            options: DataSourcesSubtab.allCases,
            selection: navigation.dataSourcesSubtab,
            titleForOption: { $0.title },
            expands: false
        ) { subtab in
            navigation.selectDataSourcesSubtab(subtab)
        }
        .padding(.top, 14)

        switch navigation.dataSourcesSubtab {
        case .agents:
            let sources = orderedAgentSources
            let groupedUsageByBrand = DataSourcesSessionGrouping.groupedUsage(from: store.sessions)
            let resolvedUsageBySourceId = Dictionary(
                uniqueKeysWithValues: sources.map { source in
                    (source.id, resolvedUsage(for: source, groupedUsageByBrand: groupedUsageByBrand))
                }
            )

            let driftedSources = sources.filter { $0.hookDrifted && !$0.hookInstalled }

            fleetSummaryBar(sources: sources, usageBySourceId: resolvedUsageBySourceId)
                .id("tour-agent-fleet")
                .padding(.top, 18)

            if !driftedSources.isEmpty {
                agentHookDriftBanner(driftedSources)
                    .padding(.top, 12)
            }

            Text("AI 工具接入与交互 Hook")
                .font(VigilSettingsTypography.sectionTitle)
                .tracking(0.2)
                .foregroundStyle(VigilSettingsTheme.sectionTitle)
                .padding(.top, driftedSources.isEmpty ? 18 : 14)
                .padding(.bottom, 8)
                .padding(.horizontal, 2)

            LazyVGrid(
                columns: [
                    GridItem(.flexible(), spacing: 12),
                    GridItem(.flexible(), spacing: 12),
                ],
                alignment: .leading,
                spacing: 12
            ) {
                ForEach(Array(sources.enumerated()), id: \.element.id) { offset, source in
                    let usage = resolvedUsageBySourceId[source.id]
                        ?? resolvedUsage(for: source, groupedUsageByBrand: groupedUsageByBrand)
                    let card = gridAgentSourceCard(source, usage: usage)
                        .id("agent-source-\(source.id)")
                    if offset == 0 {
                        card.settingsTourAnchor(.agentFleet)
                    } else {
                        card
                    }
                }
            }
            .task(id: navigation.focusedSourceNonce) {
                let nonce = navigation.focusedSourceNonce
                guard nonce > 0, navigation.focusedSourceId != nil else { return }
                try? await Task.sleep(nanoseconds: 2_400_000_000)
                guard !Task.isCancelled, navigation.focusedSourceNonce == nonce else { return }
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.25)) {
                    navigation.focusedSourceId = nil
                }
            }

        case .models:
            LlmSettingsView(store: store, showPageHeader: false)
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
                description: "~/.claude/projects 实时尾随；挂载 Hook 后可在灵动岛直接放行授权与回答 AskUserQuestion。"
            )
        case ManagedAgentSourceId.codex.rawValue:
            return AgentSourceMetadata(
                title: "OpenAI Codex",
                description: "~/.codex/sessions CLI 与桌面端共享日志实时尾随；支持挂载 hooks.json 灵动岛确认。"
            )
        case ManagedAgentSourceId.workbuddy.rawValue:
            return AgentSourceMetadata(
                title: "WorkBuddy",
                description: "~/.workbuddy/projects 与任务库实时尾随；支持挂载 settings.json 灵动岛确认与问答 Hook。"
            )
        case ManagedAgentSourceId.antigravity.rawValue:
            return AgentSourceMetadata(
                title: "Antigravity",
                description: "transcript.jsonl 与后台面板无感放行；支持挂载 PreToolUse 问答与高危拦截 Hook。"
            )
        case ManagedAgentSourceId.pi.rawValue:
            return AgentSourceMetadata(
                title: "Pi Coding Agent",
                description: "~/.pi/agent/sessions 树形会话尾随；支持安装 Vigil 心跳与高危拦截扩展。"
            )
        case ManagedAgentSourceId.dsh.rawValue:
            return AgentSourceMetadata(
                title: "DeepSeek Harness",
                description: "~/.dsh/sessions 事件日志实时尾随；支持挂载 Claude 兼容 Hook 审批与双皮肤切换。"
            )
        case ManagedAgentSourceId.copilot.rawValue:
            return AgentSourceMetadata(
                title: "GitHub Copilot",
                description: "~/.copilot/session-state 会话日志实时尾随；支持挂载 hooks/vigil.json 红线硬拦截与遥测。"
            )
        default:
            return AgentSourceMetadata(
                title: AgentBrand.displayName(for: source.id),
                description: source.hookConfigPath ?? "实时监听该数据源的本地会话日志。"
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
        return ("未安装", Color.white.opacity(0.42))
    }

    private func variantTitle(for brand: AgentBrand) -> String? {
        switch brand {
        case .claude:
            // 展示台仅展示两款真实可见造型，点击一次即切换一款，避免 3 态轮转出现“点了没变”的困惑。
            return claudeVariant == .lamp ? ClaudeMascotVariant.lamp.title : ClaudeMascotVariant.classic.title
        case .pi:
            return piVariant.title
        case .dsh:
            return dshVariant.title
        case .copilot:
            return copilotVariant == .hover ? CopilotMascotVariant.hover.title : CopilotMascotVariant.classic.title
        case .gemini, .codex, .workbuddy:
            return nil
        }
    }

    private func cycleMascotVariant(for brand: AgentBrand) {
        switch brand {
        case .claude:
            claudeVariantRaw = (claudeVariant == .lamp ? ClaudeMascotVariant.classic : ClaudeMascotVariant.lamp).rawValue
        case .pi:
            piVariantRaw = piVariant.next.rawValue
        case .dsh:
            dshVariantRaw = dshVariant.next.rawValue
        case .copilot:
            copilotVariantRaw = (copilotVariant == .hover ? CopilotMascotVariant.classic : CopilotMascotVariant.hover).rawValue
        case .gemini, .codex, .workbuddy:
            break
        }
    }

    @ViewBuilder
    private func mascotVariantPill(for brand: AgentBrand) -> some View {
        if let title = variantTitle(for: brand) {
            let supportsAutoMode = (brand == .claude || brand == .copilot)
            let tooltip = supportsAutoMode
                ? "在灵动岛上点击 AI 图标触发 AI 解读；在此处点击可切换造型（右键可设自动态），当前为 \(title)"
                : "在灵动岛上点击 AI 图标触发 AI 解读；在此处点击可切换造型，当前为 \(title)"
            MascotVariantSwitchButton(
                title: title,
                tooltip: tooltip,
                onToggle: {
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.82)) {
                        cycleMascotVariant(for: brand)
                    }
                }
            )
            .contextMenu {
                if brand == .claude {
                    Button(claudeVariant == .auto ? "✓ 运行时自动亮灯" : "运行时自动亮灯（空闲呆萌 / 运行台灯）") {
                        claudeVariantRaw = ClaudeMascotVariant.auto.rawValue
                    }
                } else if brand == .copilot {
                    Button(copilotVariant == .auto ? "✓ 运行时自动浮空" : "运行时自动浮空（空闲平视 / 运行仰视）") {
                        copilotVariantRaw = CopilotMascotVariant.auto.rawValue
                    }
                }
            }
        }
    }

    // MARK: - 顶部全员用量总览条 + 2 列等大展示台网格

    private struct ResolvedAgentUsage {
        let trackedSessions: Int
        let totalTurns: Int
        let totalActions: Int
        let totalTokens: Int
        let outputTokens: Int
        let lastActivityAt: Double?
        let latestModel: String?
    }

    private struct UsageMetricCell {
        let value: String
        let label: String
        let valueColor: Color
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

    private func usageMetricStrip(cells: [UsageMetricCell]) -> some View {
        HStack(spacing: 0) {
            ForEach(Array(cells.enumerated()), id: \.offset) { index, cell in
                if index > 0 {
                    Rectangle()
                        .fill(Color.white.opacity(0.06))
                        .frame(width: 1)
                        .padding(.vertical, 6)
                }

                VStack(spacing: 2) {
                    Text(cell.value)
                        .font(VigilSettingsTypography.bodyCode)
                        .monospacedDigit()
                        .foregroundStyle(cell.valueColor)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                    Text(cell.label)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.white.opacity(0.035))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(Color.white.opacity(0.06), lineWidth: 1)
                )
        )
    }

    private func gridAgentSourceCard(_ source: AgentSourceStatus, usage: ResolvedAgentUsage) -> some View {
        let meta = metadata(for: source)
        let badge = sourceStatusBadge(for: source)
        let brand = AgentBrand(agentType: source.id)
        let isProcessing = source.activeSessionCount > 0 && source.monitoringEnabled
        let isHookInFlight = store.inFlightSourceIds.contains(source.id)
        let feedback = store.lastSourceControlResult?.sourceId == source.id ? store.lastSourceControlResult : nil
        let activity = formattedRelativeTime(usage.lastActivityAt, isActive: source.activeSessionCount > 0)
        let cardShape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let isFocused = navigation.focusedSourceId == source.id

        return VStack(alignment: .leading, spacing: 0) {
            // 上半区：绝对主角 3D 手办聚光展示台（高 128pt，手办 90pt，占整卡 ~63% 视觉比重）
            agentMascotStage(
                source: source,
                brand: brand,
                badge: badge,
                isProcessing: isProcessing,
                showStatusBadge: true
            )
            .frame(maxWidth: .infinity)
            .frame(height: 128)

            Rectangle()
                .fill(Color.white.opacity(0.06))
                .frame(height: 1)

            // 下半区：极简紧凑铭牌底座（高密度信息 + 迷你控件，不抢手办主角位）
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 8) {
                    Text(meta.title)
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    HStack(spacing: 5) {
                        Text("监听")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(source.monitoringEnabled ? VigilSettingsTheme.rowDescription : VigilSettingsTheme.metaText)
                            .fixedSize(horizontal: true, vertical: false)

                        CompactSourceSwitch(
                            isOn: source.monitoringEnabled,
                            accessibilityTitle: "监听 \(meta.title)"
                        ) { enabled in
                            store.setAgentSourceMonitoring(sourceId: source.id, enabled: enabled)
                        }
                    }
                    .layoutPriority(1)
                }
                .frame(height: 18)

                // 单行高密度指标流（彻底取代空旷三栏 -- 灰盒与截断废话）
                compactUsageLine(
                    source: source,
                    usage: usage,
                    activity: activity
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: 15)
                .help(meta.description)

                // 克制微操作底栏：左小号中性 Hook 微按钮，右模型名或反馈
                HStack(alignment: .center, spacing: 8) {
                    if source.hookSupported {
                        compactHookChip(for: source, isInFlight: isHookInFlight)
                    } else {
                        Text("无侵入日志监听")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }

                    Spacer(minLength: 4)

                    if let feedback, let message = feedback.message, !message.isEmpty {
                        feedbackLine(feedback: feedback, message: message, lineLimit: 1)
                    } else if let model = usage.latestModel, !model.isEmpty {
                        Text(model)
                            .font(VigilSettingsTypography.codeMedium)
                            .foregroundStyle(Color.white.opacity(0.54))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .frame(height: 22, alignment: .leading)

                let shortPath = compactConfigPath(source.hookConfigPath)
                let pathText = source.hookSupported
                    ? (shortPath.map { "写入 \($0)，可随时卸载" } ?? "写入本机 Hook 配置，可随时卸载")
                    : (shortPath.map { "只读监听 \($0)，不改写配置" } ?? "只读监听本地日志，不改写配置")
                let pathTooltip = source.hookSupported
                    ? "仅向 \(shortPath ?? "本机配置文件") 增量写入 Vigil Hook 配置，不影响你原有的设置与其他插件，可随时卸载。"
                    : "仅只读监听 \(shortPath ?? "本地日志目录")，不会修改你原有的配置文件。"

                Text(pathText)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .frame(height: 14, alignment: .leading)
                    .help(pathTooltip)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(
            ZStack {
                cardShape.fill(VigilSettingsTheme.groupBackground)
                if isFocused {
                    cardShape.fill(PulsePalette.sky.opacity(0.06))
                }
            }
        )
        .clipShape(cardShape)
        .overlay(
            cardShape.stroke(
                isFocused ? PulsePalette.sky.opacity(0.72) : VigilSettingsTheme.groupBorder,
                lineWidth: isFocused ? 1.5 : 1
            )
        )
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: isFocused)
    }

    @ViewBuilder
    private func compactUsageLine(
        source: AgentSourceStatus,
        usage: ResolvedAgentUsage,
        activity: (text: String, tint: Color)
    ) -> some View {
        let hasMetrics = usage.totalTokens > 0 || usage.totalTurns > 0 || usage.totalActions > 0
        if hasMetrics {
            HStack(spacing: 5) {
                if usage.totalTokens > 0 {
                    compactMetricPair(value: formattedTokenCount(usage.totalTokens), suffix: "用量")
                }
                if usage.totalTurns > 0 {
                    if usage.totalTokens > 0 { compactDotSeparator }
                    compactMetricPair(value: "\(usage.totalTurns)", suffix: "轮")
                }
                if usage.totalActions > 0 {
                    compactDotSeparator
                    compactMetricPair(value: "\(usage.totalActions)", suffix: "步")
                }
                if activity.text != "--" {
                    compactDotSeparator
                    Text(activity.text)
                        .font(VigilSettingsTypography.captionMedium)
                        .monospacedDigit()
                        .foregroundStyle(
                            source.activeSessionCount > 0
                                ? PulsePalette.emerald.opacity(0.92)
                                : VigilSettingsTheme.metaText
                        )
                        .lineLimit(1)
                }
            }
        } else {
            HStack(spacing: 5) {
                Text(activity.text != "--" ? "最近 \(activity.text)" : "暂无会话记录")
                    .font(VigilSettingsTypography.captionMedium)
                    .monospacedDigit()
                    .foregroundStyle(activity.text != "--" ? Color.white.opacity(0.54) : VigilSettingsTheme.metaText)
                    .lineLimit(1)
            }
        }
    }

    private func compactMetricPair(value: String, suffix: String) -> some View {
        HStack(spacing: 2) {
            Text(value)
                .font(VigilSettingsTypography.codeMedium)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
            Text(suffix)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
        }
        .lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)
    }

    private var compactDotSeparator: some View {
        Text("·")
            .font(VigilSettingsTypography.captionStrong)
            .foregroundStyle(Color.white.opacity(0.28))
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
            configPath: compactConfigPath(source.hookConfigPath)
        ) {
            store.toggleAgentSourceHook(sourceId: source.id, install: !source.hookInstalled)
        }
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

            Text("\(names) 的 Vigil Hook 似乎被外部配置变更移除（如 CC Switch 切源），可一键恢复且保留原 Provider 配置。")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 6) {
                VigilActionButton(
                    title: isRestoring
                        ? "恢复中…"
                        : (sources.count == 1 ? "一键恢复" : "全部恢复（\(sources.count)）"),
                    icon: "arrow.counterclockwise",
                    tone: .accent,
                    compact: true
                ) {
                    for source in sources where !store.inFlightSourceIds.contains(source.id) {
                        store.toggleAgentSourceHook(sourceId: source.id, install: true)
                    }
                }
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
            // 左区：标题 + 大号等宽总 Token + 5pt 品牌占比分布条
            VStack(alignment: .leading, spacing: 5) {
                Text("全员近期用量")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(Color.white.opacity(0.56))
                    .lineLimit(1)

                if totalFleetTokens > 0 {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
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

                fleetProportionBar(pairs: resolvedPairs, totalTokens: totalFleetTokens, barHeight: 5)
                    .padding(.top, 2)
            }
            .frame(minWidth: 168, maxWidth: 215, alignment: .leading)

            Rectangle()
                .fill(Color.white.opacity(0.07))
                .frame(width: 1, height: 54)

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
                                Text(store.isBatchHookInstallInFlight ? "安装中…" : "一键补齐 Hook（\(missingHooks.count)）")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .monospacedDigit()
                                    .lineLimit(1)
                            }
                            .foregroundStyle(store.isBatchHookInstallInFlight ? Color.white.opacity(0.65) : PulsePalette.sky)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.sky.opacity(store.isBatchHookInstallInFlight ? 0.08 : 0.14))
                                    .overlay(
                                        Capsule(style: .continuous)
                                            .stroke(PulsePalette.sky.opacity(0.28), lineWidth: 0.75)
                                    )
                            )
                            .fixedSize(horizontal: true, vertical: false)
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .disabled(store.isBatchHookInstallInFlight)
                    } else if supportedHooks > 0 && installedHooks == supportedHooks {
                        Text("Hook 全部就绪")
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
        .padding(.vertical, 13)
        .frame(maxWidth: .infinity, minHeight: 86, alignment: .leading)
        .background(barShape.fill(VigilSettingsTheme.groupBackground))
        .clipShape(barShape)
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
            GeometryReader { geo in
                let gap: CGFloat = 1.5
                let totalGap = CGFloat(max(0, nonZero.count - 1)) * gap
                let usableWidth = max(0, geo.size.width - totalGap)
                let weights = nonZero.map { max(Double($0.1.totalTokens), Double(totalTokens) * 0.03) }
                let weightSum = max(1, weights.reduce(0, +))

                HStack(spacing: gap) {
                    ForEach(Array(nonZero.enumerated()), id: \.element.0.id) { idx, item in
                        let width = usableWidth * CGFloat(weights[idx] / weightSum)
                        RoundedRectangle(cornerRadius: 2, style: .continuous)
                            .fill(AgentBrand(agentType: item.0.id).accentColor.opacity(0.92))
                            .frame(width: max(2, width), height: barHeight)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .clipShape(Capsule(style: .continuous))
            }
            .frame(height: barHeight)
        } else {
            Capsule(style: .continuous)
                .fill(Color.white.opacity(0.08))
                .frame(height: barHeight)
        }
    }

    private func agentMascotStage(
        source: AgentSourceStatus,
        brand: AgentBrand,
        badge: (title: String, tint: Color),
        isProcessing: Bool,
        showStatusBadge: Bool
    ) -> some View {
        ZStack {
            Color(agentPulseHex: 0x0C1018)

            // 顶部极柔和聚光灯晕（纯 RadialGradient，零 .blur），让 3D 手办自然立在陈列柜聚光下
            RadialGradient(
                colors: [
                    Color.white.opacity(0.055),
                    brand.accentColor.opacity(0.03),
                    Color.clear,
                ],
                center: UnitPoint(x: 0.5, y: 0.28),
                startRadius: 6,
                endRadius: 96
            )
            .allowsHitTesting(false)

            // 底部暗场聚光底座与贴地微影（零 .blur）
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                ZStack {
                    Ellipse()
                        .fill(
                            RadialGradient(
                                colors: [
                                    brand.accentColor.opacity(isProcessing ? 0.16 : 0.08),
                                    Color.white.opacity(0.045),
                                    Color.clear,
                                ],
                                center: .center,
                                startRadius: 4,
                                endRadius: 56
                            )
                        )
                        .frame(width: 116, height: 24)

                    Ellipse()
                        .fill(
                            RadialGradient(
                                colors: [
                                    Color.black.opacity(0.48),
                                    Color.clear,
                                ],
                                center: .center,
                                startRadius: 2,
                                endRadius: 36
                            )
                        )
                        .frame(width: 72, height: 12)
                        .offset(y: -1)
                }
                .padding(.bottom, 6)
            }
            .allowsHitTesting(false)

            // 绝对 C 位：90pt 大尺寸 3D 手办（面积为原 64pt 的 2 倍；支持换肤的品牌点击手办本身也能切换）
            Group {
                if let currentVariantTitle = variantTitle(for: brand) {
                    let supportsAutoMode = (brand == .claude || brand == .copilot)
                    let mascotTooltip = supportsAutoMode
                        ? "在灵动岛上点击 AI 图标触发 AI 解读；在此处点击可切换造型（右键可设自动态），当前为 \(currentVariantTitle)"
                        : "在灵动岛上点击 AI 图标触发 AI 解读；在此处点击可切换造型，当前为 \(currentVariantTitle)"
                    Button {
                        withAnimation(.spring(response: 0.24, dampingFraction: 0.82)) {
                            cycleMascotVariant(for: brand)
                        }
                    } label: {
                        AgentLogoView(
                            agentType: source.id,
                            isProcessing: isProcessing,
                            size: 90
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .contextMenu {
                        if brand == .claude {
                            Button(claudeVariant == .auto ? "✓ 运行时自动亮灯" : "运行时自动亮灯（空闲呆萌 / 运行台灯）") {
                                claudeVariantRaw = ClaudeMascotVariant.auto.rawValue
                            }
                        } else if brand == .copilot {
                            Button(copilotVariant == .auto ? "✓ 运行时自动浮空" : "运行时自动浮空（空闲平视 / 运行仰视）") {
                                copilotVariantRaw = CopilotMascotVariant.auto.rawValue
                            }
                        }
                    }
                    .help(mascotTooltip)
                } else {
                    AgentLogoView(
                        agentType: source.id,
                        isProcessing: isProcessing,
                        size: 90
                    )
                    .help("在灵动岛上点击 AI 图标触发 AI 解读")
                }
            }
            .padding(.top, 8)

            // 左上无框极轻状态微标（不画笨重灰胶囊，绝不抢手办主角位）
            if showStatusBadge {
                HStack(spacing: 5) {
                    Circle()
                        .fill(badge.tint)
                        .frame(width: 5.5, height: 5.5)
                    Text(badge.title)
                        .font(VigilSettingsTypography.captionMedium)
                        .monospacedDigit()
                        .foregroundStyle(
                            source.activeSessionCount > 0
                                ? PulsePalette.emerald.opacity(0.92)
                                : Color.white.opacity(0.52)
                        )
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .padding(.top, 10)
                .padding(.leading, 11)
            }

            mascotVariantPill(for: brand)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                .padding(.top, 8)
                .padding(.trailing, 9)

            if let instructionSpec = AgentInstructionFileResolver.resolve(
                sourceId: source.id,
                harnessPackPath: source.harnessPackPath
            ) {
                MascotInstructionFileButton(spec: instructionSpec)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                    .padding(.bottom, 8)
                    .padding(.trailing, 9)
            }
        }
    }

    private func hookActionButton(for source: AgentSourceStatus, isInFlight: Bool) -> some View {
        VigilActionButton(
            title: isInFlight ? "处理中" : (source.hookInstalled ? "卸载审批 Hook" : "挂载审批 Hook"),
            icon: isInFlight ? "arrow.triangle.2.circlepath" : (source.hookInstalled ? "checkmark.circle.fill" : "link"),
            tone: source.hookInstalled ? .emerald : .accent
        ) {
            store.toggleAgentSourceHook(sourceId: source.id, install: !source.hookInstalled)
        }
        .disabled(isInFlight)
        .opacity(isInFlight ? 0.55 : 1.0)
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

// MARK: - Tab 5: 已装文件与卸载

private struct AboutSettingsTab: View {
    let store: PulseStore
    let accessibilityMonitor: AccessibilityTrustMonitor
    let navigation: SettingsNavigationModel
    let onStartTour: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isRefreshedState = false
    @State private var refreshRotationDegrees: Double = 0
    @State private var refreshResetTask: Task<Void, Never>?
    @State private var showManagedArtifacts = false
    @State private var diagnosticPreview: DiagnosticBundlePreview?
    @State private var isBuildingDiagnosticPreview = false

    var body: some View {
        VigilAboutBrandHeroCard(
            versionText: formattedBundleVersion
        )

        VigilSettingsSection("已装文件与一键卸载", isFirst: true) {
            VigilSettingsRow(
                title: "查看已写入本机的全部文件与一键卸载",
                description: "实时盘点本机已写入的 Hook、后台服务、规范手册与拦截规则，支持单条撤回或一键无痕卸载。"
            ) {
                VigilActionButton(
                    title: showManagedArtifacts ? "收起清单" : "查看与卸载",
                    icon: showManagedArtifacts ? "chevron.up" : "tray.full",
                    tone: showManagedArtifacts ? .neutral : .accent
                ) {
                    withAnimation(
                        reduceMotion
                            ? .easeOut(duration: 0.14)
                            : .spring(response: 0.26, dampingFraction: 0.86)
                    ) {
                        showManagedArtifacts.toggle()
                    }
                }
            }
        }

        if showManagedArtifacts {
            ManagedArtifactsView(
                store: store,
                showPageHeader: false,
                onUpgradeToL3: { draft in
                    navigation.openPolicyRuleDraft(draft)
                },
                onNarrowPolicyGuard: { item in
                    navigation.inspectPolicyGuardArtifact(item)
                }
            )
            .padding(.top, 14)
        }

        VigilSettingsSection("系统权限体检", isFirst: false) {
            VigilSettingsRow(
                title: "macOS 辅助功能（Accessibility）",
                description: "用于感知宿主前台窗口状态、检测待确认提醒，以及一键精准跳转回对应终端 Tab / IDE 会话窗口。"
            ) {
                HStack(spacing: 10) {
                    VigilStatusBadge(
                        title: accessibilityMonitor.isTrusted ? "已开启" : "待开启",
                        tint: accessibilityMonitor.isTrusted ? PulsePalette.emerald : PulsePalette.amber
                    )
                    VigilActionButton(
                        title: "前往系统设置",
                        icon: "lock.shield",
                        tone: accessibilityMonitor.isTrusted ? .neutral : .accent
                    ) {
                        accessibilityMonitor.openAccessibilitySettings()
                    }
                }
            }
        }
        .id("tour-about-permissions")
        .settingsTourAnchor(.aboutPermissions)
        .onAppear {
            accessibilityMonitor.startPolling()
        }
        .onDisappear {
            accessibilityMonitor.stopPolling()
            refreshResetTask?.cancel()
            refreshResetTask = nil
        }

        VigilSettingsSection("交互引导教程") {
            onboardingTutorialRow(
                icon: "sparkles",
                tint: PulsePalette.sky,
                title: "在灵动岛上点击 AI 图标触发 AI 解读",
                description: "在灵动岛上点击 AI 图标即可按需解读当前态势与风险（不点不花钱）；在「AI 工具接入」页点击手办可切换造型（右键可设自动态）。"
            )

            VigilSettingsDivider()

            onboardingTutorialRow(
                icon: "arrow.up.right",
                tint: PulsePalette.emerald,
                title: "点击状态行 ↗ 回到原窗口",
                description: "状态耗时右侧轻点 ↗，精准切回对应的终端 Tab 或 IDE 会话窗口。"
            )

            VigilSettingsDivider()

            onboardingTutorialRow(
                icon: "bell.badge",
                tint: PulsePalette.violet,
                title: "灵动岛直批与跨应用提醒",
                description: "悬停或点击灵动岛展开控制台；待确认审批或异常卡住时自动弹出提醒，支持直接在灵动岛审批或一键跳回原窗口处理。"
            )

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "设置面板功能导览（10 步）",
                description: "带聚光灯高亮逐页讲解 AI 工具接入、外部模型、安全拦截、省时防浪费及系统权限。"
            ) {
                VigilActionButton(
                    title: "开始聚光灯导览",
                    icon: "map",
                    tone: .accent
                ) {
                    onStartTour()
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "灵动岛原地气泡演示",
                description: "立即展开灵动岛并重置引导进度，从第 1 步开始现场演示。"
            ) {
                VigilActionButton(
                    title: "在灵动岛重新演示气泡引导",
                    icon: "play.circle.fill",
                    tone: .neutral
                ) {
                    store.replayOnboardingGuide()
                }
            }
        }

        TelemetryTopologySchematicBanner(
            isConnected: store.isConnected,
            isAccessibilityTrusted: accessibilityMonitor.isTrusted,
            activeSessionCount: store.activeSessionCount
        )
        .padding(.top, 20)

        VigilSettingsSection("守护进程实时连接", isFirst: false) {
            VigilSettingsRow(
                title: "Vigil Daemon 通信链路",
                description: store.isConnected
                    ? "已连接 · \(store.activeSessionCount) 个活跃会话正在实时同步。"
                    : "未连接 · 客户端正在自动重试接入守护进程。"
            ) {
                HStack(spacing: 10) {
                    VigilStatusBadge(
                        title: store.isConnected ? "已连接" : "重连中",
                        tint: store.isConnected ? PulsePalette.emerald : PulsePalette.amber
                    )
                    VigilActionButton(
                        title: isRefreshedState ? "已刷新" : "立即重连并刷新",
                        icon: isRefreshedState ? "checkmark" : "arrow.clockwise",
                        tone: isRefreshedState ? .emerald : .neutral,
                        iconRotationDegrees: refreshRotationDegrees
                    ) {
                        triggerReconnectAndRefresh()
                    }
                }
            } footer: {
                HStack(spacing: 6) {
                    Text("Socket 路径")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                    Text(store.socketPath)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(Color.white.opacity(0.74))
                        .textSelection(.enabled)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .padding(.top, 2)
            }
        }

        VigilSettingsSection("诊断日志与重置") {
            VigilSettingsRow(
                title: "运行追踪日志",
                description: "在 Finder 中打开本地诊断日志目录（~/Library/Logs/Vigil），便于排查会话解析或连接异常。"
            ) {
                VigilActionButton(
                    title: "打开日志目录",
                    icon: "folder",
                    tone: .neutral
                ) {
                    SettingsWindowController.openLogsDirectory()
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "导出脱敏诊断包",
                description: "汇总最近 20 分钟运行追踪并自动脱敏路径、密钥与对话正文；先本地预览确认，再决定是否附到 GitHub Issue。"
            ) {
                VigilActionButton(
                    title: isBuildingDiagnosticPreview ? "正在生成…" : "预览并导出",
                    icon: "doc.badge.gearshape",
                    tone: .accent
                ) {
                    triggerBuildDiagnosticPreview()
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "恢复默认配置",
                description: "将灵动岛停靠、微展时长与自动重试等偏好全部还原为出厂推荐值。"
            ) {
                VigilTwoStepResetControl {
                    store.resetPreferencesToDefaults()
                }
            }
        }
        .sheet(item: $diagnosticPreview) { preview in
            DiagnosticBundlePreviewSheet(preview: preview, store: store)
        }
    }

    private var formattedBundleVersion: String {
        let shortVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        if let shortVersion, !shortVersion.isEmpty {
            return "v\(shortVersion)"
        }
        return "v0.1.0"
    }

    private func onboardingTutorialRow(
        icon: String,
        tint: Color,
        title: String,
        description: String
    ) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(tint)
                .frame(width: 26, height: 26)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(tint.opacity(0.14))
                )

            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                Text(description)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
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
        withAnimation(
            reduceMotion
                ? .easeOut(duration: 0.14)
                : .spring(response: 0.25, dampingFraction: 0.82)
        ) {
            isRefreshedState = true
        }

        refreshResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_400_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? .easeOut(duration: 0.14) : .easeOut(duration: 0.2)) {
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
                .foregroundStyle(VigilSettingsTheme.pageSubtitle)
            }

            HStack(spacing: 8) {
                Image(systemName: "lock.shield")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(PulsePalette.emerald)
                Text("仅保存在本机，不会自动上传；路径用户名、密钥 Token 与命令/对话正文均已脱敏。")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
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

private struct MascotVariantSwitchButton: View {
    let title: String
    let tooltip: String
    let onToggle: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 4) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(VigilSettingsTypography.captionStrong)
                Text(title)
                    .font(VigilSettingsTypography.captionMedium)
            }
            .foregroundStyle(Color.white.opacity(isHovered ? 0.92 : 0.62))
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(
                Capsule(style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.11 : 0.045))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(Color.white.opacity(isHovered ? 0.24 : 0.10), lineWidth: 0.75)
                    )
            )
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.14)) {
                isHovered = hovering
            }
            if hovering {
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
        .help(tooltip)
    }
}

/// 手办展示台右下角固定入口：一键打开对应 Agent 的全局 AGENTS.md / CLAUDE.md / copilot-instructions.md。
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
            return "一键打开 \(spec.displayPath)（右键可在 Finder 显示）"
        }
        return "尚未创建 \(spec.displayPath)，点击新建并打开"
    }

    var body: some View {
        Button {
            _ = AgentInstructionFileResolver.openInstructionFile(spec)
            existsOnDisk = FileManager.default.fileExists(atPath: spec.fileURL.path)
        } label: {
            HStack(spacing: 4) {
                Image(systemName: existsOnDisk ? "doc.text" : "doc.badge.plus")
                    .font(VigilSettingsTypography.captionStrong)
                Text(existsOnDisk ? "打开 \(spec.shortLabel)" : "新建 \(spec.shortLabel)")
                    .font(VigilSettingsTypography.codeMedium)
                    .lineLimit(1)
            }
            .foregroundStyle(
                Color.white.opacity(
                    isHovered ? 0.94 : (existsOnDisk ? 0.62 : 0.42)
                )
            )
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(
                Capsule(style: .continuous)
                    .fill(
                        Color.white.opacity(
                            isHovered ? 0.11 : (existsOnDisk ? 0.045 : 0.025)
                        )
                    )
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(
                                Color.white.opacity(
                                    isHovered ? 0.24 : (existsOnDisk ? 0.10 : 0.07)
                                ),
                                lineWidth: 0.75
                            )
                    )
            )
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onChange(of: spec.exists) { _, newValue in
            existsOnDisk = newValue
        }
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.14)) {
                isHovered = hovering
            }
            if hovering {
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
        .contextMenu {
            Button(existsOnDisk ? "打开 \(spec.fileURL.lastPathComponent)" : "新建并打开 \(spec.fileURL.lastPathComponent)") {
                _ = AgentInstructionFileResolver.openInstructionFile(spec)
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

/// 精巧静音迷你开关（28×16pt）：克制低饱和翠绿，不与 3D 手办抢视觉重心。
private struct CompactSourceSwitch: View {
    let isOn: Bool
    let accessibilityTitle: String
    let onToggle: (Bool) -> Void

    var body: some View {
        Button {
            withAnimation(.spring(response: 0.24, dampingFraction: 0.82)) {
                onToggle(!isOn)
            }
        } label: {
            ZStack(alignment: isOn ? .trailing : .leading) {
                Capsule(style: .continuous)
                    .fill(
                        isOn
                            ? Color(red: 0.15, green: 0.56, blue: 0.36)
                            : Color.white.opacity(0.14)
                    )
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(Color.white.opacity(isOn ? 0.14 : 0.10), lineWidth: 0.75)
                    )

                Circle()
                    .fill(Color.white.opacity(isOn ? 0.95 : 0.78))
                    .frame(width: 12, height: 12)
                    .padding(2)
            }
            .frame(width: 28, height: 16)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .accessibilityLabel(accessibilityTitle)
        .accessibilityValue(isOn ? "已开启" : "已关闭")
    }
}

/// 底部克制 Hook 微按钮（22pt 高）：已挂载时采用中性细描边 + 极小绿点，避免与开关双绿夹击。
private struct CompactHookActionChip: View {
    let isInstalled: Bool
    let isInFlight: Bool
    var isDrifted: Bool = false
    var configPath: String? = nil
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
        Button(action: action) {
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
                    Text(isHovered ? "卸载 Hook" : "Hook 已挂载")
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
                    Text("挂载 Hook")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.sky.opacity(0.92))
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(chipFillColor)
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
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
            withAnimation(.easeOut(duration: 0.14)) {
                isHovered = hovering
            }
            if hovering {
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
        .help(hookHelpText)
    }

    private var hookHelpText: String {
        let target = configPath ?? "本机 Hook 配置文件"
        if isInstalled {
            return "点击从 \(target) 卸载 Vigil Hook，不影响你原有的配置。"
        }
        if isDrifted {
            return "原已开启的 Hook 似乎被外部配置移除，点击一键恢复到 \(target)（不影响原有配置）。"
        }
        return "点击将 Vigil Hook 写入 \(target)，不影响你原有的设置与插件，可随时卸载。"
    }
}
