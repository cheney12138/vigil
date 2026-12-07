import SwiftUI

// ============================================================================
// SettingsView — Vigil 左右分栏设置主视图与 6 大分类面板
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)` 与 `.compositingGroup()`；
// 2. 标题上方无英文 eyebrow/kicker 标签，无渐变文字，无 emoji 图标，无嵌套卡片；
// 3. 所有交互与切页动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum HarnessWorkshopSubtab: String, CaseIterable, Identifiable {
    case strategies
    case costAudit
    case experience

    static var allCases: [HarnessWorkshopSubtab] {
        [.strategies, .experience]
    }

    var id: String { rawValue }

    var title: String {
        switch self {
        case .strategies: return "效率策略"
        case .costAudit: return "耗能解剖"
        case .experience: return "经验沉淀"
        }
    }
}

enum DataSourcesSubtab: String, CaseIterable, Identifiable {
    case agents
    case models

    var id: String { rawValue }

    var title: String {
        switch self {
        case .agents: return "Agent 接入"
        case .models: return "模型接入"
        }
    }
}

@MainActor
@Observable
final class SettingsNavigationModel {
    var selectedTab: SettingsTab
    var dataSourcesSubtab: DataSourcesSubtab
    var workshopSubtab: HarnessWorkshopSubtab
    var focusedPlaybookId: String?
    var focusedPlaybookNonce: Int = 0
    var scrollTargetId: String?
    var scrollTargetNonce: Int = 0

    init(
        initialTab: SettingsTab = .islandScreen,
        initialDataSourcesSubtab: DataSourcesSubtab = .agents,
        initialWorkshopSubtab: HarnessWorkshopSubtab = .strategies
    ) {
        self.selectedTab = initialTab
        self.dataSourcesSubtab = initialDataSourcesSubtab
        self.workshopSubtab = initialWorkshopSubtab
    }

    func requestScroll(to targetId: String) {
        scrollTargetId = targetId
        scrollTargetNonce &+= 1
    }

    func focusPlaybook(_ playbookId: String?) {
        selectedTab = .assets
        workshopSubtab = .strategies
        focusedPlaybookId = playbookId
        focusedPlaybookNonce &+= 1
        if let id = playbookId, !id.isEmpty {
            requestScroll(to: "playbook-\(id)")
        } else {
            requestScroll(to: "settingsTopAnchor")
        }
    }

    func openExperienceDistill() {
        selectedTab = .assets
        focusedPlaybookId = nil
        workshopSubtab = .experience
        requestScroll(to: "settingsTopAnchor")
    }
}

enum SettingsTab: String, CaseIterable, Identifiable {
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
        case .rulesAndAudit: return "审批与门禁"
        case .assets: return "经验资产库"
        case .automation: return "运行与守护"
        case .dataSources: return "Agent 接入"
        case .costAudit: return "耗能透视"
        case .about: return "关于与卸载"
        }
    }

    var icon: String {
        switch self {
        case .islandScreen: return "macwindow.on.rectangle"
        case .rulesAndAudit: return "checkmark.shield"
        case .assets: return "sparkles.rectangle.stack"
        case .automation: return "bolt.shield"
        case .dataSources: return "cable.connector"
        case .costAudit: return "flame"
        case .about: return "info.circle"
        }
    }
}

private struct VigilEmbedInScrollViewKey: EnvironmentKey {
    static let defaultValue: Bool = true
}

extension EnvironmentValues {
    var vigilEmbedInScrollView: Bool {
        get { self[VigilEmbedInScrollViewKey.self] }
        set { self[VigilEmbedInScrollViewKey.self] = newValue }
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

    @State private var hoveredTab: SettingsTab?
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
        initialWorkshopSubtab: HarnessWorkshopSubtab = .strategies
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
        HStack(spacing: 0) {
            sidebar
                .frame(width: 208)

            Rectangle()
                .fill(VigilSettingsTheme.sectionDivider)
                .frame(width: 1)

            contentPane
                .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
        }
        .frame(minWidth: 760, minHeight: 520)
        .background(VigilSettingsTheme.contentBackground)
        .preferredColorScheme(.dark)
        .focusEffectDisabled()
    }

    // MARK: - 左侧导航栏

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            // 为窗口左上角红黄绿交通灯留出 38pt 安全内边距
            VigilSidebarBrandHeader()
                .padding(.top, 38)
                .padding(.horizontal, 20)
                .padding(.bottom, 14)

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
            .padding(.horizontal, 10)

            Spacer(minLength: 16)

            VigilSidebarFooterView(store: store, reduceMotion: reduceMotion)
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
        }
        .background(VigilSettingsTheme.sidebarBackground)
    }

    private func sidebarButton(for tab: SettingsTab) -> some View {
        let isSelected = navigation.selectedTab == tab
        let isHovered = hoveredTab == tab

        return Button {
            if navigation.selectedTab == tab {
                scrollToTopNonce &+= 1
            } else {
                navigation.selectedTab = tab
            }
        } label: {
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
                    .font(.system(size: 13.5, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(
                        isSelected
                            ? PulsePalette.primaryText
                            : Color.white.opacity(isHovered ? 0.80 : 0.56)
                    )
                    .frame(width: 18, alignment: .center)

                Text(tab.title)
                    .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(
                        isSelected
                            ? Color.white.opacity(0.96)
                            : Color.white.opacity(isHovered ? 0.86 : 0.66)
                    )

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8.5)
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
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
        .animation(.easeOut(duration: 0.12), value: isHovered)
    }

    // MARK: - 右侧内容区

    private var paneTransition: AnyTransition {
        reduceMotion
            ? .opacity
            : .opacity.combined(with: .offset(y: 6))
    }

    @ViewBuilder
    private var contentPane: some View {
        let paneContent = LazyVStack(alignment: .leading, spacing: 0) {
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
                    accessibilityMonitor: accessibilityMonitor
                )
            }
        }
        .padding(.horizontal, 28)
        .padding(.top, 26)
        .padding(.bottom, 32)
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

        Group {
            if embedInScrollView {
                ScrollViewReader { proxy in
                    ScrollView(.vertical, showsIndicators: true) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            Color.clear
                                .frame(height: 0)
                                .id("settingsTopAnchor")

                            paneContent
                        }
                    }
                    .id(navigation.selectedTab)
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
        .background(VigilSettingsTheme.contentBackground)
    }
}

private struct VigilSidebarFooterView: View {
    let store: PulseStore
    let reduceMotion: Bool
    @State private var isHoveringIssue = false

    private static let githubIssueURL = URL(string: "https://github.com/cheney12138/vigil/issues/new")!

    var body: some View {
        let shortVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"

        VStack(alignment: .leading, spacing: 8) {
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
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.76))

                Spacer(minLength: 0)
            }

            HStack(spacing: 6) {
                Text("v\(shortVersion)")
                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.42))

                Spacer(minLength: 4)

                Button {
                    NSWorkspace.shared.open(Self.githubIssueURL)
                } label: {
                    HStack(spacing: 2.5) {
                        Text("提 Issue")
                            .font(.system(size: 11, weight: .medium))
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 8.5, weight: .semibold))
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
                .font(.system(size: 20, weight: .bold))
                .foregroundStyle(VigilSettingsTheme.pageTitle)

            Text(subtitle)
                .font(.system(size: 12.5, weight: .regular))
                .foregroundStyle(VigilSettingsTheme.pageSubtitle)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 6)
                .padding(.bottom, hasBanner ? 16 : 2)

            if hasBanner {
                banner()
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
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(PulsePalette.sky.opacity(0.85))
                    Text(store.screenPlacementMode.summary)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.66))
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
                                .font(.system(size: 11.5, weight: .semibold))
                            Text("已在屏幕顶部触发微展预览")
                                .font(.system(size: 12, weight: .medium))
                        }
                        .foregroundStyle(PulsePalette.emerald)
                        .transition(.opacity)
                    }
                }
            }
        }

        VigilSettingsSection("授权与异常提醒") {
            VigilSettingsRow(
                title: "待确认授权自动弹开",
                description: "当后台会话需要确认终端命令、跨目录读写或回答问题时，立即展开灵动岛置顶展示确认卡；关闭后仅在岛底显示轻量提示胶囊。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.autoExpandOnApproval,
                    accessibilityTitle: "待确认授权自动弹开"
                ) { enabled in
                    store.setAutoExpandOnApproval(enabled)
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "异常与卡死主动冒泡",
                description: "收起状态下若检测到命令超时卡住或连续报错循环，在灵动岛下方弹出简短告警条。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.alertBannerEnabled,
                    accessibilityTitle: "异常与卡死主动冒泡"
                ) { enabled in
                    store.setAlertBannerEnabled(enabled)
                }
            }

            VigilCollapsibleSubRow(isVisible: store.alertBannerEnabled) {
                VigilSettingsRow(
                    title: "告警条停留时长",
                    description: "收起态告警条在自动收回前的保留秒数。"
                ) {
                    VigilSegmentedPicker(
                        options: AlertDurationPreset.allCases,
                        selection: store.alertBannerDurationPreset,
                        titleForOption: \.title,
                        expands: false
                    ) { preset in
                        store.setAlertBannerDurationPreset(preset)
                    }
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
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(Color.white.opacity(0.62))
                            .frame(width: 14)

                        Slider(value: $soundVolume, in: 0...1, step: 0.05)
                            .frame(width: 136)
                            .tint(PulsePalette.emerald)
                            .accessibilityLabel("提示音量")

                        Text("\(Int((soundVolume * 100).rounded()))%")
                            .font(.system(size: 11.5, weight: .medium, design: .monospaced))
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
                    title: "夜间勿扰（23:00–08:00）",
                    description: "在 23:00 至次日 08:00 之间自动静音全部事件提示音。"
                ) {
                    VigilAnimatedToggle(
                        isOn: quietHoursEnabled,
                        accessibilityTitle: "夜间勿扰 23:00 到 08:00"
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
                .font(.system(size: 11, weight: .medium))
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
                title: "审批规则、原生转发与审计账本已统一收口至「审批与门禁」",
                description: "集中管理 Vigil 前置拦截、GUI / TUI 原生弹窗转发策略与审批拦截审计记录。"
            ) {
                VigilActionButton(
                    title: "前往管理",
                    icon: "checkmark.shield",
                    tone: .accent
                ) {
                    navigation.selectedTab = .rulesAndAudit
                }
            }
        }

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

        VigilSettingsSection("系统启动") {
            VigilSettingsRow(
                title: "登录 macOS 时自动启动",
                description: "开机进入桌面后自动在顶部菜单栏与灵动岛启动 Vigil 监护面板。"
            ) {
                VigilAnimatedToggle(
                    isOn: loginItemModel.isEnabled,
                    accessibilityTitle: "登录 macOS 时自动启动"
                ) { enabled in
                    loginItemModel.setEnabled(enabled)
                }
            } footer: {
                if loginItemModel.requiresApproval {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.circle")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(PulsePalette.amber)
                        Text("系统正在等待你在「系统设置 → 通用 → 登录项」中批准 Vigil 自启。")
                            .font(.system(size: 12, weight: .regular))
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
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(PulsePalette.warn)
                            .padding(.top, 1.5)
                        Text(errorMessage)
                            .font(.system(size: 12, weight: .regular))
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
            HStack(alignment: .center, spacing: 14) {
                HStack(alignment: .center, spacing: 8) {
                    Circle()
                        .fill(store.isConnected ? PulsePalette.emerald : PulsePalette.amber)
                        .frame(width: 6, height: 6)

                    VStack(alignment: .leading, spacing: 3) {
                        Text("Vigil 后台守护进程")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .fixedSize(horizontal: false, vertical: true)

                        Text("\(store.isConnected ? "运行中" : "未连接") · \(store.daemonProbe.launchAgentInstalled ? "LaunchAgent 已开启" : "LaunchAgent 未开启")")
                            .font(.system(size: 12, weight: .regular))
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
                title: "开机自启与崩溃保活（LaunchAgent）",
                description: "随 macOS 登录自动启动并在异常退出后 3 秒内自动拉起"
            ) {
                Toggle(
                    "开机自启与崩溃保活（LaunchAgent）",
                    isOn: Binding(
                        get: { store.daemonProbe.launchAgentInstalled },
                        set: { next in
                            store.setLaunchAgentEnabled(next)
                        }
                    )
                )
                .toggleStyle(.switch)
                .labelsHidden()
                .disabled(!store.daemonProbe.canManageLocally || store.isDaemonActionInFlight)
            }

            if let notice = store.lastDaemonActionNotice?.trimmingCharacters(in: .whitespacesAndNewlines),
               !notice.isEmpty {
                VigilSettingsDivider()

                Text(notice)
                    .font(.system(size: 10, weight: .regular))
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
            return "统一管理 \(orderedAgentSources.count) 类 Coding Agent 的实时会话监听、审批 Hook 与全局规范文件入口。"
        case .models:
            return "自动发现本机已登录模型渠道，为「手办解读」与「经验复核」指定模型或接入外部 API，修改后实时热生效。"
        }
    }

    var body: some View {
        SettingsPageHeader(
            title: "Agent 接入",
            subtitle: pageSubtitle
        )

        VigilSegmentedPicker(
            options: DataSourcesSubtab.allCases,
            selection: navigation.dataSourcesSubtab,
            titleForOption: { $0.title },
            expands: false
        ) { subtab in
            navigation.dataSourcesSubtab = subtab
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

            fleetSummaryBar(sources: sources, usageBySourceId: resolvedUsageBySourceId)
                .padding(.top, 18)

            Text("Agent 数据源与交互 Hook")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(VigilSettingsTheme.sectionTitle)
                .padding(.top, 18)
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
                ForEach(sources, id: \.id) { source in
                    let usage = resolvedUsageBySourceId[source.id]
                        ?? resolvedUsage(for: source, groupedUsageByBrand: groupedUsageByBrand)
                    gridAgentSourceCard(source, usage: usage)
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
            MascotVariantSwitchButton(
                title: title,
                tooltip: "点击切换手办造型：当前为 \(title)",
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
            return ("--", Color.white.opacity(0.92))
        }
        let seconds = timestamp > 1_000_000_000_000 ? timestamp / 1000.0 : timestamp
        let delta = max(0, Date().timeIntervalSince1970 - seconds)
        if delta < 60 {
            return ("刚刚", Color.white.opacity(0.92))
        }
        if delta < 3600 {
            return ("\(Int(delta / 60))m 前", Color.white.opacity(0.92))
        }
        if delta < 86400 {
            return ("\(Int(delta / 3600))h 前", Color.white.opacity(0.92))
        }
        return ("\(Int(delta / 86400))d 前", Color.white.opacity(0.92))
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
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundStyle(cell.valueColor)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                    Text(cell.label)
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.44))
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
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    CompactSourceSwitch(
                        isOn: source.monitoringEnabled,
                        accessibilityTitle: "监听 \(meta.title)"
                    ) { enabled in
                        store.setAgentSourceMonitoring(sourceId: source.id, enabled: enabled)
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
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Color.white.opacity(0.38))
                    }

                    Spacer(minLength: 4)

                    if let feedback, let message = feedback.message, !message.isEmpty {
                        feedbackLine(feedback: feedback, message: message, lineLimit: 1)
                    } else if let model = usage.latestModel, !model.isEmpty {
                        Text(model)
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.54))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .frame(height: 22, alignment: .leading)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(cardShape.fill(VigilSettingsTheme.groupBackground))
        .clipShape(cardShape)
        .overlay(cardShape.stroke(VigilSettingsTheme.groupBorder, lineWidth: 1))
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
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(
                            source.activeSessionCount > 0
                                ? PulsePalette.emerald.opacity(0.92)
                                : Color.white.opacity(0.50)
                        )
                        .lineLimit(1)
                }
            }
        } else {
            HStack(spacing: 5) {
                if activity.text != "--" {
                    Text("最近 \(activity.text)")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.54))
                        .lineLimit(1)
                    if let shortPath = compactConfigPath(source.hookConfigPath) {
                        compactDotSeparator
                        Text(shortPath)
                            .font(.system(size: 10, weight: .regular, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.36))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                } else {
                    Text(compactConfigPath(source.hookConfigPath) ?? "暂无会话记录")
                        .font(.system(size: 10, weight: .regular, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.38))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
        }
    }

    private func compactMetricPair(value: String, suffix: String) -> some View {
        HStack(spacing: 2) {
            Text(value)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(Color.white.opacity(0.88))
            Text(suffix)
                .font(.system(size: 10, weight: .regular))
                .foregroundStyle(Color.white.opacity(0.42))
        }
        .lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)
    }

    private var compactDotSeparator: some View {
        Text("·")
            .font(.system(size: 10, weight: .bold))
            .foregroundStyle(Color.white.opacity(0.24))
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
            isInFlight: isInFlight
        ) {
            store.toggleAgentSourceHook(sourceId: source.id, install: !source.hookInstalled)
        }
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
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.56))
                    .lineLimit(1)

                if totalFleetTokens > 0 {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        Text(formattedTokenCount(totalFleetTokens))
                            .font(.system(size: 22, weight: .bold, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.95))
                            .lineLimit(1)
                        Text("tokens")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Color.white.opacity(0.46))
                            .lineLimit(1)
                    }
                } else {
                    Text("待观测")
                        .font(.system(size: 19, weight: .bold))
                        .foregroundStyle(Color.white.opacity(0.46))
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
                        valueColor: activeTotal > 0 ? PulsePalette.emerald : Color.white.opacity(0.92)
                    )

                    Rectangle()
                        .fill(Color.white.opacity(0.06))
                        .frame(width: 1, height: 24)

                    fleetSummaryMetric(
                        value: "\(readyCount)/\(sources.count)",
                        label: "已就绪",
                        valueColor: Color.white.opacity(0.92)
                    )

                    Rectangle()
                        .fill(Color.white.opacity(0.06))
                        .frame(width: 1, height: 24)

                    fleetSummaryMetric(
                        value: "\(installedHooks)/\(supportedHooks)",
                        label: "Hook",
                        valueColor: (installedHooks == supportedHooks && supportedHooks > 0)
                            ? PulsePalette.emerald
                            : Color.white.opacity(0.92)
                    )
                }

                HStack(alignment: .center, spacing: 6) {
                    Text("累计 \(totalTurns) 轮")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.62))
                        .lineLimit(1)
                    if totalActions > 0 {
                        Text("· \(totalActions) 次动作")
                            .font(.system(size: 10.5, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.44))
                            .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    if !missingHooks.isEmpty {
                        Button {
                            store.installMissingAgentHooks()
                        } label: {
                            HStack(alignment: .center, spacing: 4) {
                                Image(systemName: store.isBatchHookInstallInFlight ? "arrow.triangle.2.circlepath" : "link.badge.plus")
                                    .font(.system(size: 9, weight: .semibold))
                                Text(store.isBatchHookInstallInFlight ? "安装中…" : "一键补齐 Hook (\(missingHooks.count))")
                                    .font(.system(size: 10, weight: .semibold))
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
                            .font(.system(size: 9.5, weight: .medium))
                            .foregroundStyle(PulsePalette.emerald.opacity(0.8))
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
                .font(.system(size: 15, weight: .bold, design: .monospaced))
                .foregroundStyle(valueColor)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
            Text(label)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(Color.white.opacity(0.46))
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
                    .help("点击切换造型：当前为 \(currentVariantTitle)")
                } else {
                    AgentLogoView(
                        agentType: source.id,
                        isProcessing: isProcessing,
                        size: 90
                    )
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
                        .font(.system(size: 10.5, weight: .medium))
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
                .font(.system(size: 11, weight: .medium))
                .padding(.top, 1)
            Text(message)
                .font(.system(size: 11, weight: .regular))
                .lineLimit(lineLimit)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: lineLimit > 1)
        }
        .foregroundStyle(feedback.ok ? PulsePalette.emerald.opacity(0.92) : PulsePalette.warn.opacity(0.94))
        .help(message)
    }
}

// MARK: - Tab 5: 关于与卸载

private struct AboutSettingsTab: View {
    let store: PulseStore
    let accessibilityMonitor: AccessibilityTrustMonitor

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isRefreshedState = false
    @State private var refreshRotationDegrees: Double = 0
    @State private var refreshResetTask: Task<Void, Never>?
    @State private var showManagedArtifacts = false

    var body: some View {
        VigilAboutBrandHeroCard(
            versionText: formattedBundleVersion
        )
        .padding(.bottom, 18)

        VigilSettingsSection("系统权限体检", isFirst: true) {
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
                title: "戳 3D 手办触发 AI 解读",
                description: "任务结束后直接点击 3D 手办，按需生成实质改动与关键取舍的中文交付解读。"
            )

            VigilSettingsDivider()

            onboardingTutorialRow(
                icon: "arrow.up.right",
                tint: PulsePalette.emerald,
                title: "点击状态行 ↗ 回原窗口",
                description: "状态耗时右侧轻点 ↗，精准切回对应终端 Tab / IDE 会话窗口。"
            )

            VigilSettingsDivider()

            onboardingTutorialRow(
                icon: "bell.badge",
                tint: PulsePalette.violet,
                title: "灵动岛直批与跨应用提醒",
                description: "悬停或点击灵动岛展开控制台；待确认审批或异常卡住时自动弹出提醒，支持直批 Hook 门禁或一键跳回原窗口处理。"
            )

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "灵动岛原地气泡演示",
                description: "立即展开灵动岛并重置引导进度，从第 1 步开始现场演示。"
            ) {
                VigilActionButton(
                    title: "在灵动岛重新演示气泡引导",
                    icon: "play.circle.fill",
                    tone: .accent
                ) {
                    store.replayOnboardingGuide()
                }
            }
        }

        VigilSettingsSection("守护进程实时连接") {
            TelemetryTopologySchematicBanner(
                isConnected: store.isConnected,
                isAccessibilityTrusted: accessibilityMonitor.isTrusted,
                activeSessionCount: store.activeSessionCount
            )
            .padding(.horizontal, 14)
            .padding(.top, 14)
            .padding(.bottom, 4)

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
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.48))
                    Text(store.socketPath)
                        .font(.system(size: 11.5, weight: .regular, design: .monospaced))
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
                title: "恢复默认配置",
                description: "将灵动岛停靠、微展时长、自动回切与自动重试等偏好全部还原为出厂推荐值。"
            ) {
                VigilTwoStepResetControl {
                    store.resetPreferencesToDefaults()
                }
            }
        }

        VigilSettingsSection("托管与卸载") {
            VigilSettingsRow(
                title: "白盒托管盘点与无痕卸载",
                description: "实时盘点本机已写入的 Hook、LaunchAgent 与 rules.json 等托管资产，支持单条撤回或一键无痕卸载。"
            ) {
                VigilActionButton(
                    title: showManagedArtifacts ? "收起托管盘点" : "查看与卸载",
                    icon: showManagedArtifacts ? "chevron.up" : "tray.full",
                    tone: .neutral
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
            ManagedArtifactsView(store: store)
                .padding(.top, 16)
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
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 26, height: 26)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(tint.opacity(0.14))
                )

            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                Text(description)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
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
}

private struct MascotVariantSwitchButton: View {
    let title: String
    let tooltip: String
    let onToggle: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 3.5) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 9, weight: .semibold))
                Text(title)
                    .font(.system(size: 10, weight: .medium))
            }
            .foregroundStyle(Color.white.opacity(isHovered ? 0.92 : 0.62))
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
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
            HStack(spacing: 3.5) {
                Image(systemName: existsOnDisk ? "doc.text" : "doc.badge.plus")
                    .font(.system(size: 8.5, weight: .semibold))
                Text(spec.shortLabel)
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .lineLimit(1)
            }
            .foregroundStyle(
                Color.white.opacity(
                    isHovered ? 0.94 : (existsOnDisk ? 0.62 : 0.42)
                )
            )
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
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
                Button("打开 Vigil 效率规则 (\(secondaryURL.lastPathComponent))") {
                    AgentInstructionFileResolver.openFileURL(secondaryURL)
                }
            }
            Divider()
            Button("在 Finder 中显示") {
                AgentInstructionFileResolver.revealInFinder(spec)
            }
            Button("复制路径 (\(spec.displayPath))") {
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
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if isInFlight {
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.66))
                    Text("处理中…")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.72))
                } else if isInstalled {
                    Circle()
                        .fill(isHovered ? PulsePalette.coral.opacity(0.88) : PulsePalette.emerald.opacity(0.85))
                        .frame(width: 5, height: 5)
                    Text(isHovered ? "卸载 Hook" : "Hook 已挂载")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(isHovered ? PulsePalette.coral.opacity(0.92) : Color.white.opacity(0.72))
                } else {
                    Image(systemName: "link")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(PulsePalette.sky.opacity(0.88))
                    Text("挂载 Hook")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(PulsePalette.sky.opacity(0.92))
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3.5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(
                        isInstalled
                            ? (isHovered ? PulsePalette.coral.opacity(0.10) : Color.white.opacity(0.045))
                            : PulsePalette.sky.opacity(isHovered ? 0.16 : 0.10)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(
                                isInstalled
                                    ? (isHovered ? PulsePalette.coral.opacity(0.28) : Color.white.opacity(0.10))
                                    : PulsePalette.sky.opacity(isHovered ? 0.36 : 0.24),
                                lineWidth: 0.75
                            )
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
        .help(isInstalled ? "点击卸载审批 Hook" : "点击挂载审批 Hook")
    }
}
