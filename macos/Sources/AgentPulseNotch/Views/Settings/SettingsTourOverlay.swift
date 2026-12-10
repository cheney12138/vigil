import SwiftUI

// ============================================================================
// SettingsTourOverlay — Vigil 设置面板 10 步聚光灯交互导览核心引擎与浮层
//
// 设计与渲染红线：
// 1. 全文件不使用 `.shadow(...)`、`.blur(...)` 与 `.compositingGroup()`；
// 2. 遮罩挖洞使用 `Path` + `FillStyle(eoFill: true)`，卡片层次使用实色提亮 + 双层细描边；
// 3. 零小数 pt 字体、零 emoji 图标，全部动效响应 `@Environment(\.accessibilityReduceMotion)`；
// 4. 所有按钮禁用焦点环（`.focusable(false).focusEffectDisabled()`）。
// ============================================================================

enum SettingsTourCoordinateSpace {
    static let name = "vigilSettingsTourSpace"
}

enum SettingsTourAnchorID: String, Hashable, CaseIterable, Sendable {
    case contentViewport
    case sidebarNav
    case agentFleet
    case llmAssignment
    case rulesPreGate
    case rulesNativeForward
    case islandPlacement
    case workshopSummary
    case costControls
    case automationGuards
    case aboutPermissions
}

enum SettingsTourPreferredSide: Equatable, Sendable {
    case trailing
    case bottom
    case top
    case leading
}

enum SettingsTourStep: Int, CaseIterable, Identifiable, Equatable, Sendable {
    case welcomeMap = 0
    case agentSources = 1
    case modelSetup = 2
    case safetyGate = 3
    case nativeForwardAndHealth = 4
    case islandPlacement = 5
    case experienceWorkshop = 6
    case costAudit = 7
    case automationDaemon = 8
    case permissionsAndReplay = 9

    var id: Int { rawValue }
    var stepNumber: Int { rawValue + 1 }
    var totalSteps: Int { Self.allCases.count }
    var isFirst: Bool { rawValue == 0 }
    var isLast: Bool { rawValue == Self.allCases.count - 1 }

    var previous: SettingsTourStep? {
        SettingsTourStep(rawValue: rawValue - 1)
    }

    var next: SettingsTourStep? {
        SettingsTourStep(rawValue: rawValue + 1)
    }

    var route: SettingsRoute {
        switch self {
        case .welcomeMap:
            return SettingsRoute(tab: .islandScreen, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        case .agentSources:
            return SettingsRoute(tab: .dataSources, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        case .modelSetup:
            return SettingsRoute(tab: .dataSources, dataSourcesSubtab: .models, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        case .safetyGate:
            return SettingsRoute(tab: .rulesAndAudit, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        case .nativeForwardAndHealth:
            return SettingsRoute(tab: .rulesAndAudit, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .hostNativeForward)
        case .islandPlacement:
            return SettingsRoute(tab: .islandScreen, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        case .experienceWorkshop:
            return SettingsRoute(tab: .assets, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        case .costAudit:
            return SettingsRoute(tab: .costAudit, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        case .automationDaemon:
            return SettingsRoute(tab: .automation, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        case .permissionsAndReplay:
            return SettingsRoute(tab: .about, dataSourcesSubtab: .agents, workshopSubtab: .strategies, rulesSubtab: .vigilPreGate)
        }
    }

    var anchorID: SettingsTourAnchorID {
        switch self {
        case .welcomeMap: return .sidebarNav
        case .agentSources: return .agentFleet
        case .modelSetup: return .llmAssignment
        case .safetyGate: return .rulesPreGate
        case .nativeForwardAndHealth: return .rulesNativeForward
        case .islandPlacement: return .islandPlacement
        case .experienceWorkshop: return .workshopSummary
        case .costAudit: return .costControls
        case .automationDaemon: return .automationGuards
        case .permissionsAndReplay: return .aboutPermissions
        }
    }

    var scrollTargetID: String {
        switch self {
        case .welcomeMap: return "settingsTopAnchor"
        case .agentSources: return "tour-agent-fleet"
        case .modelSetup: return "settingsTopAnchor"
        case .safetyGate: return "settingsTopAnchor"
        case .nativeForwardAndHealth: return "tour-rules-native-forward"
        case .islandPlacement: return "tour-island-placement"
        case .experienceWorkshop: return "settingsTopAnchor"
        case .costAudit: return "settingsTopAnchor"
        case .automationDaemon: return "settingsTopAnchor"
        case .permissionsAndReplay: return "tour-about-permissions"
        }
    }

    var preferredSide: SettingsTourPreferredSide {
        switch self {
        case .welcomeMap, .agentSources:
            return .trailing
        case .modelSetup, .safetyGate, .nativeForwardAndHealth, .islandPlacement,
             .experienceWorkshop, .costAudit, .automationDaemon, .permissionsAndReplay:
            return .bottom
        }
    }

    var spotlightCornerRadius: CGFloat {
        switch self {
        case .welcomeMap: return 10
        case .agentSources: return 14
        case .modelSetup, .safetyGate, .nativeForwardAndHealth, .islandPlacement,
             .experienceWorkshop, .costAudit, .automationDaemon, .permissionsAndReplay:
            return 12
        }
    }

    var spotlightMaxVisibleHeight: CGFloat? {
        switch self {
        case .welcomeMap: return nil
        case .agentSources: return 280
        case .modelSetup: return 240
        case .safetyGate: return 240
        case .nativeForwardAndHealth: return 240
        case .islandPlacement: return 240
        case .experienceWorkshop: return 220
        case .costAudit: return 250
        case .automationDaemon: return 220
        case .permissionsAndReplay: return 200
        }
    }

    var icon: String {
        switch self {
        case .welcomeMap: return "waveform.path.ecg"
        case .agentSources: return "cable.connector"
        case .modelSetup: return "cpu"
        case .safetyGate: return "checkmark.shield"
        case .nativeForwardAndHealth: return "stethoscope"
        case .islandPlacement: return "macwindow.on.rectangle"
        case .experienceWorkshop: return "sparkles.rectangle.stack"
        case .costAudit: return "shield.checkered"
        case .automationDaemon: return "bolt.shield"
        case .permissionsAndReplay: return "lock.shield"
        }
    }

    var title: String {
        switch self {
        case .welcomeMap: return "欢迎使用 Vigil · 功能地图"
        case .agentSources: return "第一步：接入常用 AI 工具"
        case .modelSetup: return "按需配模型，不点绝不花钱"
        case .safetyGate: return "高危命令先问你，不怕手滑"
        case .nativeForwardAndHealth: return "前台自动退让与配置体检"
        case .islandPlacement: return "决定灵动岛停在哪块屏幕"
        case .experienceWorkshop: return "把踩过的坑沉淀成规范"
        case .costAudit: return "省时防浪费护栏"
        case .automationDaemon: return "防撞车、断网重试与离桌通知"
        case .permissionsAndReplay: return "检查辅助功能，随时可回看"
        }
    }

    var body: String {
        switch self {
        case .welcomeMap:
            return "左侧按日常使用频率排好了全部设置：上面管灵动岛露面和安全拦截，中间看规范沉淀与运行守护，下面接 AI 工具、配模型和开省时护栏。"
        case .agentSources:
            return "每张卡片对应一个 AI 编程工具。打开右上角「监听」就能在灵动岛看进度；挂载 Hook 后，确认弹窗也能转到灵动岛处理。"
        case .modelSetup:
            return "Vigil 会自动发现本机已登录的模型渠道，也支持手动接入外部或本地模型，为「AI 解读」和「经验复核」分别指定模型。"
        case .safetyGate:
            return "推荐开启「无窗防乱推」和「高危命令二次确认」，在强推代码或删文件前先由灵动岛弹窗问你。"
        case .nativeForwardAndHealth:
            return "你正盯着工具窗口时，确认弹窗会直接让给原窗口显示；切去别处办公时才由灵动岛接管提醒。"
        case .islandPlacement:
            return "多屏办公时可以在这里挑停靠屏幕、开全屏自动隐藏，并设置鼠标扫过展开还是点击展开。"
        case .experienceWorkshop:
            return "「效率策略」会结合历史记录推荐少返工的规则；「经验沉淀」能把平时纠正 AI 的话转成可复用的规范或拦截规则。"
        case .costAudit:
            return "遇到 AI 反复通读大文件、跑易卡死搜索或续聊闲置长对话时，直接自动拦停并展示真实省下的次数与时间。"
        case .automationDaemon:
            return "同时开多个 AI 改同一项目时可开启「文件撞车提醒」；下方还能配断网自动重试、开机自启与离桌远程通知。"
        case .permissionsAndReplay:
            return "开启「辅助功能」权限后，Vigil 才能识别前台窗口，并支持从灵动岛一键跳回原终端或编辑器。"
        }
    }

    var tip: String {
        switch self {
        case .welcomeMap:
            return "核心监听和拦截都在本机完成，不额外花额度；配好一次后平时交给顶部灵动岛即可。"
        case .agentSources:
            return "每张卡片底部都标出了实际改写的本机配置路径，不会影响原有设置，随时可一键卸载。"
        case .modelSetup:
            return "只有你在灵动岛点击 AI 图标或手动点复核时才会调用模型；不配模型也完全不影响监控、拦截与回滚。"
        case .safetyGate:
            return "拒绝时顺手写一句理由，Vigil 会直接把这句话退回给 AI 帮它纠偏。"
        case .nativeForwardAndHealth:
            return "如果之前装过其他插件留下失效配置，可以用下方的「健康体检」标出行号并一键清理。"
        case .islandPlacement:
            return "担心菜单栏误触就把「鼠标悬停自动展开」关掉；遇到待确认审批时，全屏下也会破例弹出来。"
        case .experienceWorkshop:
            return "本地初筛不消耗额度，每条规则落盘前都能先用沙箱测效果，绝不私自改动项目代码。"
        case .costAudit:
            return "全部统计都基于本机历史日志离线计算，不会额外消耗任何模型额度。"
        case .automationDaemon:
            return "提醒默认关闭，平常零打扰；离桌通知修改开关或渠道后，记得点击「保存配置」才会生效。"
        case .permissionsAndReplay:
            return "页面支持 ⌘[ 和 ⌘] 前进后退；以后在侧边栏左下角「新手导览」或本页都能随时重开引导。"
        }
    }
}

// MARK: - 环境值 & 锚点上报

private struct VigilSettingsTourActiveKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

extension EnvironmentValues {
    var vigilSettingsTourActive: Bool {
        get { self[VigilSettingsTourActiveKey.self] }
        set { self[VigilSettingsTourActiveKey.self] = newValue }
    }
}

struct SettingsTourAnchorsPreferenceKey: PreferenceKey {
    static let defaultValue: [SettingsTourAnchorID: CGRect] = [:]

    static func reduce(value: inout [SettingsTourAnchorID: CGRect], nextValue: () -> [SettingsTourAnchorID: CGRect]) {
        for (key, rect) in nextValue() {
            value[key] = rect
        }
    }
}

private struct SettingsTourAnchorModifier: ViewModifier {
    let anchorID: SettingsTourAnchorID
    @Environment(\.vigilSettingsTourActive) private var isTourActive

    func body(content: Content) -> some View {
        content
            .background {
                if isTourActive {
                    GeometryReader { proxy in
                        let rect = proxy.frame(in: .named(SettingsTourCoordinateSpace.name))
                        Color.clear.preference(
                            key: SettingsTourAnchorsPreferenceKey.self,
                            value: (rect.width > 1 && rect.height > 1) ? [anchorID: rect] : [:]
                        )
                    }
                }
            }
    }
}

extension View {
    func settingsTourAnchor(_ id: SettingsTourAnchorID) -> some View {
        modifier(SettingsTourAnchorModifier(anchorID: id))
    }
}

// MARK: - 导览状态控制器

@MainActor
@Observable
final class SettingsTourController {
    private let userDefaults: UserDefaults
    private(set) var activeStep: SettingsTourStep? = nil
    private(set) var savedRouteBeforeTour: SettingsRoute? = nil

    var isActive: Bool { activeStep != nil }

    init(userDefaults: UserDefaults = .standard) {
        self.userDefaults = userDefaults
    }

    func hasCompletedTour() -> Bool {
        userDefaults.bool(forKey: VigilPreferenceKeys.hasCompletedSettingsTour)
    }

    @discardableResult
    func triggerIfEligible(navigation: SettingsNavigationModel) -> Bool {
        guard !isActive, !hasCompletedTour() else {
            return false
        }
        start(navigation: navigation)
        return true
    }

    func start(
        navigation: SettingsNavigationModel,
        initialStep: SettingsTourStep = .welcomeMap,
        resetCompletion: Bool = false
    ) {
        if savedRouteBeforeTour == nil {
            savedRouteBeforeTour = navigation.currentRoute
        }
        if resetCompletion {
            userDefaults.set(false, forKey: VigilPreferenceKeys.hasCompletedSettingsTour)
        }
        activeStep = initialStep
        navigation.applyTourRoute(initialStep.route, scrollTo: initialStep.scrollTargetID)
    }

    func jump(to step: SettingsTourStep, navigation: SettingsNavigationModel) {
        if savedRouteBeforeTour == nil {
            savedRouteBeforeTour = navigation.currentRoute
        }
        activeStep = step
        navigation.applyTourRoute(step.route, scrollTo: step.scrollTargetID)
    }

    func goToNext(navigation: SettingsNavigationModel) {
        guard let current = activeStep else { return }
        if let next = current.next {
            jump(to: next, navigation: navigation)
        } else {
            complete(navigation: navigation)
        }
    }

    func goToPrevious(navigation: SettingsNavigationModel) {
        guard let current = activeStep, let previous = current.previous else { return }
        jump(to: previous, navigation: navigation)
    }

    func skip(navigation: SettingsNavigationModel, restorePreviousRoute: Bool = true) {
        finish(navigation: navigation, restorePreviousRoute: restorePreviousRoute)
    }

    func complete(navigation: SettingsNavigationModel, restorePreviousRoute: Bool = true) {
        finish(navigation: navigation, restorePreviousRoute: restorePreviousRoute)
    }

    private func finish(navigation: SettingsNavigationModel, restorePreviousRoute: Bool) {
        userDefaults.set(true, forKey: VigilPreferenceKeys.hasCompletedSettingsTour)
        activeStep = nil
        let previousRoute = savedRouteBeforeTour
        savedRouteBeforeTour = nil
        if restorePreviousRoute, let previousRoute {
            navigation.applyTourRoute(previousRoute, scrollTo: "settingsTopAnchor")
        }
    }
}

// MARK: - 纯几何计算引擎

enum SettingsTourPlacementEngine {
    enum PointerEdge: Equatable, Sendable {
        case none
        case top(tipX: CGFloat)
        case bottom(tipX: CGFloat)
        case leading(tipY: CGFloat)
        case trailing(tipY: CGFloat)
    }

    struct PlacementResult: Equatable, Sendable {
        let cutoutRect: CGRect?
        let cardOrigin: CGPoint
        let cardWidth: CGFloat
        let pointerEdge: PointerEdge
    }

    static func anchorsDiffer(
        _ lhs: [SettingsTourAnchorID: CGRect],
        _ rhs: [SettingsTourAnchorID: CGRect],
        tolerance: CGFloat = 0.5
    ) -> Bool {
        guard lhs.count == rhs.count else { return true }
        for (key, lhsRect) in lhs {
            guard let rhsRect = rhs[key] else { return true }
            if abs(lhsRect.origin.x - rhsRect.origin.x) > tolerance
                || abs(lhsRect.origin.y - rhsRect.origin.y) > tolerance
                || abs(lhsRect.size.width - rhsRect.size.width) > tolerance
                || abs(lhsRect.size.height - rhsRect.size.height) > tolerance {
                return true
            }
        }
        return false
    }

    static func computeSpotlightCutout(
        rawRect: CGRect?,
        viewportRect: CGRect?,
        isSidebarAnchor: Bool,
        padding: CGFloat = 6,
        maxHeight: CGFloat? = nil
    ) -> CGRect? {
        guard let rawRect, rawRect.width > 1, rawRect.height > 1 else {
            return nil
        }

        var working = rawRect
        if !isSidebarAnchor, let viewportRect, viewportRect.width > 4, viewportRect.height > 4 {
            let safeViewport = viewportRect.insetBy(dx: 2, dy: 2)
            let intersected = working.intersection(safeViewport)
            guard !intersected.isNull, !intersected.isEmpty, intersected.height >= 16, intersected.width >= 16 else {
                return nil
            }
            working = intersected
        }

        if let maxHeight, maxHeight > 0, working.height > maxHeight {
            working.size.height = maxHeight
        }

        var expanded = working.insetBy(dx: -padding, dy: -padding)
        if !isSidebarAnchor, let viewportRect, viewportRect.width > 8, viewportRect.height > 8 {
            let clampRect = viewportRect.insetBy(dx: 4, dy: 4)
            expanded = expanded.intersection(clampRect)
            guard !expanded.isNull, !expanded.isEmpty, expanded.width >= 16, expanded.height >= 16 else {
                return nil
            }
        }

        return expanded
    }

    static func computePlacement(
        containerSize: CGSize,
        cutoutRect: CGRect?,
        cardSize: CGSize,
        preferredSide: SettingsTourPreferredSide,
        margin: CGFloat = 16,
        gap: CGFloat = 14
    ) -> PlacementResult {
        let cardWidth = min(cardSize.width, max(260, containerSize.width - margin * 2))
        let cardHeight = max(cardSize.height, 1)
        let maxX = max(margin, containerSize.width - cardWidth - margin)
        let maxY = max(margin, containerSize.height - cardHeight - margin)

        func clampX(_ value: CGFloat) -> CGFloat {
            min(max(value, margin), maxX)
        }

        func clampY(_ value: CGFloat) -> CGFloat {
            min(max(value, margin), maxY)
        }

        func clampTipX(_ value: CGFloat) -> CGFloat {
            let minTip: CGFloat = 28
            let maxTip = max(minTip, cardWidth - 28)
            return min(max(value, minTip), maxTip)
        }

        func clampTipY(_ value: CGFloat) -> CGFloat {
            let minTip: CGFloat = 28
            let maxTip = max(minTip, cardHeight - 28)
            return min(max(value, minTip), maxTip)
        }

        guard let cutout = cutoutRect else {
            let centeredX: CGFloat
            if containerSize.width >= cardWidth + 240 {
                let sidebarOffset: CGFloat = 209
                centeredX = sidebarOffset + (containerSize.width - sidebarOffset - cardWidth) / 2
            } else {
                centeredX = (containerSize.width - cardWidth) / 2
            }
            let centeredY = (containerSize.height - cardHeight) * 0.56
            return PlacementResult(
                cutoutRect: nil,
                cardOrigin: CGPoint(x: clampX(centeredX), y: clampY(centeredY)),
                cardWidth: cardWidth,
                pointerEdge: .none
            )
        }

        let orderedSides = candidateSides(for: preferredSide)
        for side in orderedSides {
            switch side {
            case .bottom:
                let y = cutout.maxY + gap
                if y + cardHeight <= containerSize.height - margin,
                   cardWidth <= containerSize.width - margin * 2 {
                    let x = clampX(cutout.minX + 24)
                    let targetWorldX = horizontalPointerWorldX(for: cutout, cardWidth: cardWidth)
                    return PlacementResult(
                        cutoutRect: cutout,
                        cardOrigin: CGPoint(x: x, y: clampY(y)),
                        cardWidth: cardWidth,
                        pointerEdge: .top(tipX: clampTipX(targetWorldX - x))
                    )
                }

            case .top:
                let y = cutout.minY - gap - cardHeight
                if y >= margin,
                   y + cardHeight <= containerSize.height - margin,
                   cardWidth <= containerSize.width - margin * 2 {
                    let x = clampX(cutout.minX + 24)
                    let targetWorldX = horizontalPointerWorldX(for: cutout, cardWidth: cardWidth)
                    return PlacementResult(
                        cutoutRect: cutout,
                        cardOrigin: CGPoint(x: x, y: clampY(y)),
                        cardWidth: cardWidth,
                        pointerEdge: .bottom(tipX: clampTipX(targetWorldX - x))
                    )
                }

            case .trailing:
                let x = cutout.maxX + gap
                if x + cardWidth <= containerSize.width - margin,
                   cardHeight <= containerSize.height - margin * 2 {
                    let y = clampY(cutout.minY + 12)
                    let targetWorldY = cutout.height < 96 ? cutout.midY : cutout.minY + 48
                    return PlacementResult(
                        cutoutRect: cutout,
                        cardOrigin: CGPoint(x: clampX(x), y: y),
                        cardWidth: cardWidth,
                        pointerEdge: .leading(tipY: clampTipY(targetWorldY - y))
                    )
                }

            case .leading:
                let x = cutout.minX - gap - cardWidth
                if x >= margin,
                   x + cardWidth <= containerSize.width - margin,
                   cardHeight <= containerSize.height - margin * 2 {
                    let y = clampY(cutout.minY + 12)
                    let targetWorldY = cutout.height < 96 ? cutout.midY : cutout.minY + 48
                    return PlacementResult(
                        cutoutRect: cutout,
                        cardOrigin: CGPoint(x: clampX(x), y: y),
                        cardWidth: cardWidth,
                        pointerEdge: .trailing(tipY: clampTipY(targetWorldY - y))
                    )
                }
            }
        }

        // 兜底安全区（确保极端小窗口下卡片永不被裁出窗口外）
        let fallbackX = clampX(containerSize.width - cardWidth - margin - 8)
        let fallbackY = clampY(containerSize.height - cardHeight - margin - 8)
        return PlacementResult(
            cutoutRect: cutout,
            cardOrigin: CGPoint(x: fallbackX, y: fallbackY),
            cardWidth: cardWidth,
            pointerEdge: .none
        )
    }

    private static func candidateSides(for preferredSide: SettingsTourPreferredSide) -> [SettingsTourPreferredSide] {
        switch preferredSide {
        case .trailing:
            return [.trailing, .bottom, .top, .leading]
        case .bottom:
            return [.bottom, .top, .trailing, .leading]
        case .top:
            return [.top, .bottom, .trailing, .leading]
        case .leading:
            return [.leading, .trailing, .bottom, .top]
        }
    }

    private static func horizontalPointerWorldX(for cutout: CGRect, cardWidth: CGFloat) -> CGFloat {
        if cutout.width > cardWidth * 0.9 {
            return min(max(cutout.minX + 56, cutout.minX + 28), cutout.maxX - 28)
        }
        return cutout.midX
    }
}

// MARK: - 气泡卡片路径

private struct SettingsTourBubbleShape: Shape {
    var cornerRadius: CGFloat = 14
    var pointerEdge: SettingsTourPlacementEngine.PointerEdge
    var pointerHeight: CGFloat = 8
    var pointerWidth: CGFloat = 16

    func path(in rect: CGRect) -> Path {
        guard rect.width > 4, rect.height > 4 else {
            return Path(rect)
        }
        if pointerEdge == .none {
            return RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).path(in: rect)
        }

        let isTop: Bool
        let isBottom: Bool
        let isLeading: Bool
        let isTrailing: Bool
        switch pointerEdge {
        case .none:
            isTop = false
            isBottom = false
            isLeading = false
            isTrailing = false
        case .top:
            isTop = true
            isBottom = false
            isLeading = false
            isTrailing = false
        case .bottom:
            isTop = false
            isBottom = true
            isLeading = false
            isTrailing = false
        case .leading:
            isTop = false
            isBottom = false
            isLeading = true
            isTrailing = false
        case .trailing:
            isTop = false
            isBottom = false
            isLeading = false
            isTrailing = true
        }

        let h = pointerHeight
        let bodyLeft = rect.minX + (isLeading ? h : 0)
        let bodyRight = rect.maxX - (isTrailing ? h : 0)
        let bodyTop = rect.minY + (isTop ? h : 0)
        let bodyBottom = rect.maxY - (isBottom ? h : 0)

        let bodyWidth = max(bodyRight - bodyLeft, 4)
        let bodyHeight = max(bodyBottom - bodyTop, 4)
        let r = min(cornerRadius, bodyWidth / 2, bodyHeight / 2)
        let spanForPointer = (isTop || isBottom) ? bodyWidth : bodyHeight
        let halfW = min(pointerWidth / 2, max(0, (spanForPointer - r * 2) / 2))
        let k: CGFloat = 0.5523

        func clampedTipX(_ offsetX: CGFloat) -> CGFloat {
            let minX = bodyLeft + r + halfW + 2
            let maxX = bodyRight - r - halfW - 2
            guard minX <= maxX else { return (bodyLeft + bodyRight) / 2 }
            return min(max(rect.minX + offsetX, minX), maxX)
        }

        func clampedTipY(_ offsetY: CGFloat) -> CGFloat {
            let minY = bodyTop + r + halfW + 2
            let maxY = bodyBottom - r - halfW - 2
            guard minY <= maxY else { return (bodyTop + bodyBottom) / 2 }
            return min(max(rect.minY + offsetY, minY), maxY)
        }

        var path = Path()
        path.move(to: CGPoint(x: bodyLeft + r, y: bodyTop))

        // 顶边
        if case .top(let rawTipX) = pointerEdge, halfW > 1 {
            let tipX = clampedTipX(rawTipX)
            path.addLine(to: CGPoint(x: tipX - halfW, y: bodyTop))
            path.addLine(to: CGPoint(x: tipX - 1.5, y: rect.minY + 1.5))
            path.addQuadCurve(
                to: CGPoint(x: tipX + 1.5, y: rect.minY + 1.5),
                control: CGPoint(x: tipX, y: rect.minY)
            )
            path.addLine(to: CGPoint(x: tipX + halfW, y: bodyTop))
        }
        path.addLine(to: CGPoint(x: bodyRight - r, y: bodyTop))

        // 右上角
        path.addCurve(
            to: CGPoint(x: bodyRight, y: bodyTop + r),
            control1: CGPoint(x: bodyRight - r * (1 - k), y: bodyTop),
            control2: CGPoint(x: bodyRight, y: bodyTop + r * (1 - k))
        )

        // 右边
        if case .trailing(let rawTipY) = pointerEdge, halfW > 1 {
            let tipY = clampedTipY(rawTipY)
            path.addLine(to: CGPoint(x: bodyRight, y: tipY - halfW))
            path.addLine(to: CGPoint(x: rect.maxX - 1.5, y: tipY - 1.5))
            path.addQuadCurve(
                to: CGPoint(x: rect.maxX - 1.5, y: tipY + 1.5),
                control: CGPoint(x: rect.maxX, y: tipY)
            )
            path.addLine(to: CGPoint(x: bodyRight, y: tipY + halfW))
        }
        path.addLine(to: CGPoint(x: bodyRight, y: bodyBottom - r))

        // 右下角
        path.addCurve(
            to: CGPoint(x: bodyRight - r, y: bodyBottom),
            control1: CGPoint(x: bodyRight, y: bodyBottom - r * (1 - k)),
            control2: CGPoint(x: bodyRight - r * (1 - k), y: bodyBottom)
        )

        // 底边
        if case .bottom(let rawTipX) = pointerEdge, halfW > 1 {
            let tipX = clampedTipX(rawTipX)
            path.addLine(to: CGPoint(x: tipX + halfW, y: bodyBottom))
            path.addLine(to: CGPoint(x: tipX + 1.5, y: rect.maxY - 1.5))
            path.addQuadCurve(
                to: CGPoint(x: tipX - 1.5, y: rect.maxY - 1.5),
                control: CGPoint(x: tipX, y: rect.maxY)
            )
            path.addLine(to: CGPoint(x: tipX - halfW, y: bodyBottom))
        }
        path.addLine(to: CGPoint(x: bodyLeft + r, y: bodyBottom))

        // 左下角
        path.addCurve(
            to: CGPoint(x: bodyLeft, y: bodyBottom - r),
            control1: CGPoint(x: bodyLeft + r * (1 - k), y: bodyBottom),
            control2: CGPoint(x: bodyLeft, y: bodyBottom - r * (1 - k))
        )

        // 左边
        if case .leading(let rawTipY) = pointerEdge, halfW > 1 {
            let tipY = clampedTipY(rawTipY)
            path.addLine(to: CGPoint(x: bodyLeft, y: tipY + halfW))
            path.addLine(to: CGPoint(x: rect.minX + 1.5, y: tipY + 1.5))
            path.addQuadCurve(
                to: CGPoint(x: rect.minX + 1.5, y: tipY - 1.5),
                control: CGPoint(x: rect.minX, y: tipY)
            )
            path.addLine(to: CGPoint(x: bodyLeft, y: tipY - halfW))
        }
        path.addLine(to: CGPoint(x: bodyLeft, y: bodyTop + r))

        // 左上角
        path.addCurve(
            to: CGPoint(x: bodyLeft + r, y: bodyTop),
            control1: CGPoint(x: bodyLeft, y: bodyTop + r * (1 - k)),
            control2: CGPoint(x: bodyLeft + r * (1 - k), y: bodyTop)
        )

        path.closeSubpath()
        return path
    }
}

// MARK: - 聚光灯交互浮层

struct SettingsTourOverlay: View {
    let step: SettingsTourStep
    let anchors: [SettingsTourAnchorID: CGRect]
    let onSelectStep: (SettingsTourStep) -> Void
    let onPrevious: () -> Void
    let onNext: () -> Void
    let onSkip: () -> Void
    let onReplayNotchGuide: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var measuredCardHeight: CGFloat = 264
    @State private var isHoveringSkip = false
    @State private var isHoveringPrev = false
    @State private var isHoveringNext = false
    @State private var isHoveringNotchReplay = false

    private static let defaultCardWidth: CGFloat = 384
    private static let pointerHeight: CGFloat = 8
    private static let cardSurfaceFill = Color(agentPulseHex: 0x1A2130)
    private static let primaryButtonText = Color(agentPulseHex: 0x0A1018)

    var body: some View {
        GeometryReader { proxy in
            let containerSize = proxy.size
            let viewportRect = anchors[.contentViewport]
            let rawRect = anchors[step.anchorID]
            let cutoutRect = SettingsTourPlacementEngine.computeSpotlightCutout(
                rawRect: rawRect,
                viewportRect: viewportRect,
                isSidebarAnchor: step.anchorID == .sidebarNav,
                padding: 6,
                maxHeight: step.spotlightMaxVisibleHeight
            )
            let placement = SettingsTourPlacementEngine.computePlacement(
                containerSize: containerSize,
                cutoutRect: cutoutRect,
                cardSize: CGSize(width: Self.defaultCardWidth, height: measuredCardHeight),
                preferredSide: step.preferredSide
            )
            let stepAnimation: Animation? = reduceMotion
                ? nil
                : .spring(response: 0.28, dampingFraction: 0.88)

            ZStack(alignment: .topLeading) {
                // 1. 暗色聚光灯遮罩（even-odd 挖洞，拦截背景点击防误触）
                Path { path in
                    path.addRect(CGRect(origin: .zero, size: containerSize))
                    if let cutoutRect {
                        path.addPath(
                            RoundedRectangle(cornerRadius: step.spotlightCornerRadius, style: .continuous)
                                .path(in: cutoutRect)
                        )
                    }
                }
                .fill(Color.black.opacity(0.64), style: FillStyle(eoFill: true))
                .contentShape(Rectangle())
                .onTapGesture {
                    // 故意拦截背景点击，避免误点遮罩导致导览进度丢失
                }

                // 2. 高亮光环（零 blur，双层描边）
                if let cutoutRect {
                    let cornerRadius = step.spotlightCornerRadius
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .stroke(PulsePalette.sky.opacity(0.22), lineWidth: 5)
                        .frame(width: cutoutRect.width, height: cutoutRect.height)
                        .position(x: cutoutRect.midX, y: cutoutRect.midY)
                        .allowsHitTesting(false)

                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .stroke(PulsePalette.sky, lineWidth: 2)
                        .frame(width: cutoutRect.width, height: cutoutRect.height)
                        .position(x: cutoutRect.midX, y: cutoutRect.midY)
                        .allowsHitTesting(false)
                }

                // 3. 气泡讲解卡片
                tourCard(pointerEdge: placement.pointerEdge)
                    .frame(width: placement.cardWidth, alignment: .leading)
                    .offset(x: placement.cardOrigin.x, y: placement.cardOrigin.y)
            }
            .frame(width: containerSize.width, height: containerSize.height, alignment: .topLeading)
            .animation(stepAnimation, value: cutoutRect)
            .animation(stepAnimation, value: placement.cardOrigin)
        }
    }

    private func tourCard(pointerEdge: SettingsTourPlacementEngine.PointerEdge) -> some View {
        let bubbleShape = SettingsTourBubbleShape(
            cornerRadius: 14,
            pointerEdge: pointerEdge,
            pointerHeight: Self.pointerHeight,
            pointerWidth: 16
        )

        let topPointerPad: CGFloat = {
            if case .top = pointerEdge { return Self.pointerHeight }
            return 0
        }()
        let bottomPointerPad: CGFloat = {
            if case .bottom = pointerEdge { return Self.pointerHeight }
            return 0
        }()
        let leadingPointerPad: CGFloat = {
            if case .leading = pointerEdge { return Self.pointerHeight }
            return 0
        }()
        let trailingPointerPad: CGFloat = {
            if case .trailing = pointerEdge { return Self.pointerHeight }
            return 0
        }()

        return VStack(alignment: .leading, spacing: 12) {
            // 顶行：图标 + 标题 + 步数 + 跳过
            HStack(alignment: .center, spacing: 10) {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PulsePalette.sky.opacity(0.14))
                    .frame(width: 28, height: 28)
                    .overlay(
                        Image(systemName: step.icon)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PulsePalette.sky)
                    )

                Text(step.title)
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)

                Spacer(minLength: 6)

                Text("\(step.stepNumber) / \(step.totalSteps)")
                    .font(VigilSettingsTypography.captionMedium)
                    .monospacedDigit()
                    .foregroundStyle(Color.white.opacity(0.48))

                Button(action: onSkip) {
                    Text("跳过")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(
                            isHoveringSkip
                                ? Color.white.opacity(0.92)
                                : Color.white.opacity(0.56)
                        )
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(isHoveringSkip ? 0.08 : 0.0))
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    isHoveringSkip = hovering
                }
                .animation(.easeOut(duration: 0.12), value: isHoveringSkip)
                .help("跳过导览（Esc）")
            }

            // 正文
            Text(step.body)
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(Color.white.opacity(0.86))
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)

            // 安心提示框
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(PulsePalette.sky.opacity(0.75))
                        .padding(.top, 2)

                    Text(step.tip)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(Color.white.opacity(0.68))
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.045))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(Color.white.opacity(0.06), lineWidth: 1)
                        )
                )

                if step.isLast {
                    Button(action: onReplayNotchGuide) {
                        HStack(spacing: 4) {
                            Text("顺便去灵动岛看 3 步现场演示")
                                .font(VigilSettingsTypography.captionStrong)
                            Image(systemName: "arrow.up.right")
                                .font(VigilSettingsTypography.captionStrong)
                        }
                        .foregroundStyle(
                            isHoveringNotchReplay
                                ? Color.white.opacity(0.96)
                                : PulsePalette.sky
                        )
                        .padding(.horizontal, 4)
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .onHover { hovering in
                        isHoveringNotchReplay = hovering
                    }
                    .animation(.easeOut(duration: 0.12), value: isHoveringNotchReplay)
                }
            }

            // 底部栏：10 步进度点 + 上一步 / 下一步按钮
            HStack(alignment: .center, spacing: 8) {
                HStack(spacing: 4) {
                    ForEach(SettingsTourStep.allCases) { item in
                        let isCurrent = item == step
                        let isVisited = item.rawValue < step.rawValue
                        Button {
                            onSelectStep(item)
                        } label: {
                            Capsule(style: .continuous)
                                .fill(
                                    isCurrent
                                        ? PulsePalette.sky
                                        : Color.white.opacity(isVisited ? 0.42 : 0.18)
                                )
                                .frame(width: isCurrent ? 18 : 6, height: 6)
                                .padding(.vertical, 6)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("第 \(item.stepNumber) 步：\(item.title)")
                    }
                }

                Spacer(minLength: 8)

                if !step.isFirst {
                    Button(action: onPrevious) {
                        Text("上一步")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(Color.white.opacity(isHoveringPrev ? 0.94 : 0.80))
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(Color.white.opacity(isHoveringPrev ? 0.10 : 0.05))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                                            .stroke(Color.white.opacity(isHoveringPrev ? 0.22 : 0.14), lineWidth: 1)
                                    )
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .onHover { hovering in
                        isHoveringPrev = hovering
                    }
                    .animation(.easeOut(duration: 0.12), value: isHoveringPrev)
                    .help("上一步（←）")
                }

                Button(action: onNext) {
                    Text(step.isLast ? "完成导览" : "下一步")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(Self.primaryButtonText)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(isHoveringNext ? PulsePalette.sky : PulsePalette.sky.opacity(0.92))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .stroke(Color.white.opacity(isHoveringNext ? 0.30 : 0.18), lineWidth: 1)
                                )
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    isHoveringNext = hovering
                }
                .animation(.easeOut(duration: 0.12), value: isHoveringNext)
                .help(step.isLast ? "完成导览（→ / 回车）" : "下一步（→ / 回车）")
            }
            .padding(.top, 2)
        }
        .padding(.top, 16 + topPointerPad)
        .padding(.bottom, 16 + bottomPointerPad)
        .padding(.leading, 18 + leadingPointerPad)
        .padding(.trailing, 18 + trailingPointerPad)
        .background(
            bubbleShape
                .fill(Self.cardSurfaceFill)
        )
        .overlay(
            bubbleShape
                .stroke(Color.black.opacity(0.50), lineWidth: 2)
        )
        .overlay(
            bubbleShape
                .stroke(PulsePalette.sky.opacity(0.45), lineWidth: 1)
        )
        .background {
            GeometryReader { cardProxy in
                Color.clear
                    .onAppear {
                        updateMeasuredHeight(cardProxy.size.height)
                    }
                    .onChange(of: cardProxy.size.height) { _, newHeight in
                        updateMeasuredHeight(newHeight)
                    }
            }
        }
    }

    private func updateMeasuredHeight(_ newHeight: CGFloat) {
        guard newHeight > 1, abs(newHeight - measuredCardHeight) > 0.5 else {
            return
        }
        measuredCardHeight = newHeight
    }
}
