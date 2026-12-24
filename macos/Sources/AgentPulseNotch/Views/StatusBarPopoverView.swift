import AppKit
import SwiftUI

// ============================================================================
// StatusBarPopoverView — Vigil 深色主题菜单栏交互面板
//
// 遵循 Vigil 深色黑曜石精密仪器美学与 macOS 26 UI 红线：
// - 全程使用纯色渐变、连续圆角与 1pt 细描边，绝不使用亮白底色或重度模糊滤镜；
// - 所有交互按钮禁用焦点环（.focusable(false) + .focusEffectDisabled()）；
// - 所有动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum StatusBarPopoverLayout {
    static let width: CGFloat = 316
    static let cornerRadius: CGFloat = 16
    static let cardCornerRadius: CGFloat = 8
    static let bannerCornerRadius: CGFloat = 8
    static let gridCardHeight: CGFloat = 72
}

struct StatusBarPopoverHeightPreferenceKey: PreferenceKey {
    static var defaultValue: CGFloat = 0

    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        let next = nextValue()
        if next > 0 {
            value = next
        }
    }
}

enum StatusBarBannerTone: Equatable, Sendable {
    case critical
    case warning
    case accent
    case accentSubtle
    case healthy
    case alertRed
    case idle
}

enum StatusBarBannerAction: Equatable, Sendable {
    case startDaemon
    case expandNotch
    case none
}

enum StatusBarExperienceRoute: Equatable, Sendable {
    case unusedRulesCleanup(RulesCleanupTopFilter)
    case workflowRecommendation(String)
    case experience
}

struct StatusBarLiveBanner: Equatable, Sendable {
    let title: String
    let actionLabel: String?
    let tone: StatusBarBannerTone
    let action: StatusBarBannerAction
    let snoozeKind: JitTriggerKind?

    init(
        title: String,
        actionLabel: String?,
        tone: StatusBarBannerTone,
        action: StatusBarBannerAction,
        snoozeKind: JitTriggerKind? = nil
    ) {
        self.title = title
        self.actionLabel = actionLabel
        self.tone = tone
        self.action = action
        self.snoozeKind = snoozeKind
    }
}

struct StatusBarPopoverActions {
    var onToggleNotch: () -> Void
    var onToggleWindowFormFactor: (() -> Void)?
    var onToggleDoNotDisturb: () -> Void
    var onOpenExperience: () -> Void
    var onOpenLegacyAudit: () -> Void
    var onOpenImmuneReady: () -> Void
    var onOpenUnusedRulesCleanup: (RulesCleanupTopFilter) -> Void
    var onOpenWorkflowRecommendation: (String) -> Void
    var onOpenRulesAndAudit: () -> Void
    var onOpenCostAudit: () -> Void
    var onOpenDataSources: () -> Void
    var onOpenPreferences: () -> Void
    var onCheckForUpdates: () -> Void
    var onClearCompleted: () -> Void
    var onDaemonLifecycle: () -> Void
    var onRefresh: () -> Void
    var onRepositionNotch: () -> Void
    var onToggleAutoRetry: () -> Void
    var onOpenLogsDirectory: () -> Void
    var onReplayOnboarding: () -> Void
    var onOpenSettingsTour: () -> Void
    var onQuit: () -> Void

    init(
        onToggleNotch: @escaping () -> Void = {},
        onToggleWindowFormFactor: (() -> Void)? = nil,
        onToggleDoNotDisturb: @escaping () -> Void = {},
        onOpenExperience: @escaping () -> Void = {},
        onOpenLegacyAudit: @escaping () -> Void = {},
        onOpenImmuneReady: @escaping () -> Void = {},
        onOpenUnusedRulesCleanup: @escaping (RulesCleanupTopFilter) -> Void = { _ in },
        onOpenWorkflowRecommendation: @escaping (String) -> Void = { _ in },
        onOpenRulesAndAudit: @escaping () -> Void = {},
        onOpenCostAudit: @escaping () -> Void = {},
        onOpenDataSources: @escaping () -> Void = {},
        onOpenPreferences: @escaping () -> Void = {},
        onCheckForUpdates: @escaping () -> Void = {},
        onClearCompleted: @escaping () -> Void = {},
        onDaemonLifecycle: @escaping () -> Void = {},
        onRefresh: @escaping () -> Void = {},
        onRepositionNotch: @escaping () -> Void = {},
        onToggleAutoRetry: @escaping () -> Void = {},
        onOpenLogsDirectory: @escaping () -> Void = {},
        onReplayOnboarding: @escaping () -> Void = {},
        onOpenSettingsTour: @escaping () -> Void = {},
        onQuit: @escaping () -> Void = {}
    ) {
        self.onToggleNotch = onToggleNotch
        self.onToggleWindowFormFactor = onToggleWindowFormFactor
        self.onToggleDoNotDisturb = onToggleDoNotDisturb
        self.onOpenExperience = onOpenExperience
        self.onOpenLegacyAudit = onOpenLegacyAudit
        self.onOpenImmuneReady = onOpenImmuneReady
        self.onOpenUnusedRulesCleanup = onOpenUnusedRulesCleanup
        self.onOpenWorkflowRecommendation = onOpenWorkflowRecommendation
        self.onOpenRulesAndAudit = onOpenRulesAndAudit
        self.onOpenCostAudit = onOpenCostAudit
        self.onOpenDataSources = onOpenDataSources
        self.onOpenPreferences = onOpenPreferences
        self.onCheckForUpdates = onCheckForUpdates
        self.onClearCompleted = onClearCompleted
        self.onDaemonLifecycle = onDaemonLifecycle
        self.onRefresh = onRefresh
        self.onRepositionNotch = onRepositionNotch
        self.onToggleAutoRetry = onToggleAutoRetry
        self.onOpenLogsDirectory = onOpenLogsDirectory
        self.onReplayOnboarding = onReplayOnboarding
        self.onOpenSettingsTour = onOpenSettingsTour
        self.onQuit = onQuit
    }
}

struct StatusBarPopoverView: View {
    let store: PulseStore
    let actions: StatusBarPopoverActions
    let resourceMonitor: VigilResourceMonitor?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isMaintenanceExpanded: Bool
    @State private var isResourceBreakdownExpanded: Bool
    @State private var isUpdateHovered = false
    @State private var isBannerHovered = false
    @State private var hoveredRowId: String?

    init(
        store: PulseStore,
        actions: StatusBarPopoverActions = StatusBarPopoverActions(),
        resourceMonitor: VigilResourceMonitor? = nil,
        initialMaintenanceExpanded: Bool = false,
        initialResourceExpanded: Bool = false
    ) {
        self.store = store
        self.actions = actions
        self.resourceMonitor = resourceMonitor
        _isMaintenanceExpanded = State(initialValue: initialMaintenanceExpanded)
        _isResourceBreakdownExpanded = State(initialValue: initialResourceExpanded)
    }

    // MARK: - Pure State Resolution (SSOT for UI & Unit Tests)

    static func resolveLiveBanner(for store: PulseStore) -> StatusBarLiveBanner? {
        if !store.isConnected {
            return StatusBarLiveBanner(
                title: "后台服务未连接",
                actionLabel: "启动服务",
                tone: .critical,
                action: .startDaemon
            )
        }

        let activePendingCount = store.pendingInteractions.filter { !$0.isExpired() }.count
        if activePendingCount > 0 {
            return StatusBarLiveBanner(
                title: "有 \(activePendingCount) 项审批待确认",
                actionLabel: "去处理 ↗",
                tone: .warning,
                action: .expandNotch
            )
        }

        return nil
    }

    // MARK: - Derived View State

    private var versionLabel: String {
        let shortVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
        if let shortVersion, !shortVersion.isEmpty {
            return "v\(shortVersion)"
        }
        return "v0.1.5"
    }

    private var toggleNotchShortcutLabel: String {
        VigilHotKeyDefaults.resolvedBindings()[.togglePanel]?.displayLabel ?? "⌘⇧V"
    }

    private var busyWorkspaceCount: Int {
        store.displayWorkspaces.filter { $0.isBusy || $0.waves.contains(where: \.isRunning) }.count
    }

    private var completedWorkspaceCount: Int {
        store.clearableCompletedWorkspaceCount
    }

    private var activePendingCount: Int {
        store.pendingInteractions.filter { !$0.isExpired() }.count
    }

    private var listeningSourceCount: Int {
        store.agentSources.filter {
            $0.monitoringEnabled && ($0.detectedOnDisk || $0.activeSessionCount > 0)
        }.count
    }

    private var isSafetyGuardActive: Bool {
        store.dangerousCommandGuardEnabled
            || store.headlessGitGuardEnabled
            || store.runtimeGuardrailHintsEnabled
            || store.secretGuardEnabled
    }

    static func resolveExperienceRoute(for store: PulseStore) -> StatusBarExperienceRoute {
        if store.totalPendingRuleReviewCount > 0 || store.unreadDistillCandidateCount > 0 {
            return .unusedRulesCleanup(.pendingReview)
        }
        if let ablation = store.contextAblationSnapshot, ablation.zombieCount > 0 {
            return .unusedRulesCleanup(.unused)
        }
        if let ablation = store.contextAblationSnapshot,
           ablation.mechanicalCandidateCount > 0 || ablation.resolvedMechanicalFileCount > 0 {
            return .unusedRulesCleanup(.convertible)
        }
        if !store.legacyAssetAuditFindings.isEmpty {
            return .experience
        }
        if !store.isJitTriggerSnoozed(.workflowRecommendation),
           let firstPlaybookId = store.pendingWorkflowRecommendations.first?.id {
            return .workflowRecommendation(firstPlaybookId)
        }
        return .experience
    }

    static func resolveExperienceBadge(for store: PulseStore) -> (text: String, tint: Color, fill: Color) {
        if store.unreadDistillCandidateCount > 0 {
            return (
                "+\(store.unreadDistillCandidateCount) 新",
                PulsePalette.sky,
                PulsePalette.sky.opacity(0.16)
            )
        }
        if store.totalPendingRuleReviewCount > 0 {
            return (
                "\(store.totalPendingRuleReviewCount) 待审",
                PulsePalette.bodyText,
                Color.white.opacity(0.08)
            )
        }
        if let ablation = store.contextAblationSnapshot, ablation.zombieCount > 0 {
            return (
                "\(ablation.zombieCount) 项闲置",
                PulsePalette.amber,
                PulsePalette.amber.opacity(0.16)
            )
        }
        if let ablation = store.contextAblationSnapshot, ablation.mechanicalCandidateCount > 0 {
            return (
                "\(ablation.mechanicalCandidateCount) 条可转",
                PulsePalette.sky,
                PulsePalette.sky.opacity(0.16)
            )
        }
        if let ablation = store.contextAblationSnapshot, ablation.resolvedMechanicalFileCount > 0 {
            return (
                "\(ablation.resolvedMechanicalFileCount) 份可转",
                PulsePalette.sky,
                PulsePalette.sky.opacity(0.16)
            )
        }
        if !store.legacyAssetAuditFindings.isEmpty {
            return (
                "\(store.legacyAssetAuditFindings.count) 条复检",
                PulsePalette.amber,
                PulsePalette.amber.opacity(0.16)
            )
        }
        let workflowRecommendations = store.pendingWorkflowRecommendations
        if !workflowRecommendations.isEmpty && !store.isJitTriggerSnoozed(.workflowRecommendation) {
            return (
                "\(workflowRecommendations.count) 条新建议",
                PulsePalette.sky,
                PulsePalette.sky.opacity(0.16)
            )
        }
        if store.activeDistilledRuleCount > 0 {
            return (
                "已启用 \(store.activeDistilledRuleCount)",
                PulsePalette.emerald,
                PulsePalette.emerald.opacity(0.14)
            )
        }
        let llmEnabled = store.llmConfig?.enabled == true && (
            store.llmConfig?.activeAssetReview != nil
                || store.llmConfig?.activeDiagnosis != nil
                || store.distillIdleBudgetStatus?.hasLlmConfigured == true
        )
        let pendingSemanticCount = store.distillIdleBudgetStatus?.pendingSemanticCount ?? 0
        let dailyLimit = store.distillIdleBudgetStatus?.dailyLimit ?? store.distillPolicy.idleSemanticBudgetPerDay
        if llmEnabled && pendingSemanticCount >= 3 && dailyLimit == 0 {
            return (
                "\(pendingSemanticCount) 线索",
                PulsePalette.sky,
                PulsePalette.sky.opacity(0.16)
            )
        }
        return (
            "已同步",
            PulsePalette.metaText,
            Color.white.opacity(0.055)
        )
    }

    private var experienceBadge: (text: String, tint: Color, fill: Color) {
        Self.resolveExperienceBadge(for: store)
    }

    private var experienceSubtitle: String {
        if store.unreadDistillCandidateCount > 0 {
            return "有新规则待审阅"
        }
        if store.totalPendingRuleReviewCount > 0 {
            return "有规则建议待审阅"
        }
        if let ablation = store.contextAblationSnapshot, ablation.zombieCount > 0 {
            return "长期未用技能可归档"
        }
        if let ablation = store.contextAblationSnapshot,
           ablation.mechanicalCandidateCount > 0 || ablation.resolvedMechanicalFileCount > 0 {
            return "文档条款可转为硬拦截"
        }
        if !store.legacyAssetAuditFindings.isEmpty {
            return "冗余规则 · 建议复检清理"
        }
        if !store.pendingWorkflowRecommendations.isEmpty && !store.isJitTriggerSnoozed(.workflowRecommendation) {
            return "协作习惯 · 点击查看"
        }
        if store.activeDistilledRuleCount > 0 {
            return "已启用 \(store.activeDistilledRuleCount) 条 · 冗余清理"
        }
        return "冗余技能清理与已启用规则"
    }

    private var safetyBadge: (text: String, tint: Color, fill: Color) {
        if activePendingCount > 0 {
            return (
                "\(activePendingCount) 待批",
                PulsePalette.amber,
                PulsePalette.amber.opacity(0.16)
            )
        }
        if isSafetyGuardActive {
            return (
                "监听中",
                PulsePalette.emerald,
                PulsePalette.emerald.opacity(0.14)
            )
        }
        return (
            "已关闭",
            PulsePalette.metaText,
            Color.white.opacity(0.055)
        )
    }

    static func resolveCostAuditBadge(for audit: CostAuditSnapshot?) -> (text: String, tint: Color, fill: Color) {
        guard let audit else {
            return ("诊断", PulsePalette.metaText, Color.white.opacity(0.055))
        }
        if audit.status == .analyzing {
            return ("分析中", PulsePalette.sky, PulsePalette.sky.opacity(0.14))
        }
        if let totalIntercepts = audit.guardrailScorecard?.totalIntercepts, totalIntercepts > 0 {
            return ("已拦 \(totalIntercepts) 次", PulsePalette.emerald, PulsePalette.emerald.opacity(0.14))
        }
        let totalInput = audit.totals.burnInput + audit.totals.cacheRead + audit.totals.cacheWrite
        if totalInput > 0 {
            let hitPct = Int((Double(audit.totals.cacheRead) / Double(totalInput) * 100).rounded())
            if hitPct >= 70 {
                return ("缓存 \(hitPct)%", PulsePalette.emerald, PulsePalette.emerald.opacity(0.14))
            }
            return ("缓存 \(hitPct)%", PulsePalette.amber, PulsePalette.amber.opacity(0.15))
        }
        if audit.totals.taskCount > 0 {
            return ("\(audit.totals.taskCount) 任务", PulsePalette.bodyText, Color.white.opacity(0.08))
        }
        return ("诊断", PulsePalette.metaText, Color.white.opacity(0.055))
    }

    private var costAuditBadge: (text: String, tint: Color, fill: Color) {
        Self.resolveCostAuditBadge(for: store.costAudit)
    }

    // MARK: - Body

    var body: some View {
        let outerShape = RoundedRectangle(cornerRadius: StatusBarPopoverLayout.cornerRadius, style: .continuous)

        VStack(alignment: .leading, spacing: 0) {
            brandHeaderZone
                .padding(.horizontal, 12)
                .padding(.top, 12)
                .padding(.bottom, 8)

            liveBannerZone
                .padding(.horizontal, 12)
                .padding(.bottom, 12)

            quickGridZone
                .padding(.horizontal, 12)
                .padding(.bottom, 8)

            quickListZone
                .padding(.horizontal, 8)
                .padding(.bottom, 8)

            footerZone
        }
        .frame(width: StatusBarPopoverLayout.width)
        .background(
            ZStack(alignment: .top) {
                outerShape.fill(VigilSettingsTheme.contentBackground)
                outerShape.fill(
                    LinearGradient(
                        colors: [
                            Color.white.opacity(0.06),
                            Color.white.opacity(0.015),
                            Color.clear,
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
            }
        )
        .clipShape(outerShape)
        .overlay(
            outerShape
                .stroke(Color.white.opacity(0.11), lineWidth: 1)
        )
        .overlay(alignment: .bottom) {
            toastLayer
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: store.toastMessage)
        .background(
            GeometryReader { proxy in
                Color.clear
                    .preference(key: StatusBarPopoverHeightPreferenceKey.self, value: proxy.size.height)
            }
        )
        .environment(\.colorScheme, .dark)
    }

    // MARK: - Zone 1: 品牌头栏

    private var brandHeaderZone: some View {
        HStack(spacing: 8) {
            VigilBrandIconArtwork(size: 24)

            Text("Vigil")
                .font(NotchTypography.heroTitle)
                .tracking(-0.2)
                .foregroundStyle(PulsePalette.primaryText)

            Text(versionLabel)
                .font(NotchTypography.rowSecondaryMono)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.secondaryText)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    Capsule()
                        .fill(Color.white.opacity(0.07))
                )

            Spacer(minLength: 0)

            Button {
                actions.onCheckForUpdates()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .font(.system(size: 10, weight: .semibold))
                    Text("更新")
                        .font(NotchTypography.rowSecondaryStrong)
                }
                .foregroundStyle(isUpdateHovered ? PulsePalette.primaryText : PulsePalette.bodyText)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(isUpdateHovered ? 0.12 : 0.065))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(Color.white.opacity(isUpdateHovered ? 0.18 : 0.10), lineWidth: 1)
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                isUpdateHovered = hovering
            }
        }
    }

    // MARK: - Zone 2: 关键状态提示条 / 实时系统资源监控

    @ViewBuilder
    private var liveBannerZone: some View {
        if let banner = Self.resolveLiveBanner(for: store) {
            let style = bannerStyle(for: banner.tone)
            let isInteractive = banner.action != .none
            let shape = RoundedRectangle(cornerRadius: StatusBarPopoverLayout.bannerCornerRadius, style: .continuous)

            Group {
                if isInteractive {
                    Button {
                        triggerBannerAction(banner.action)
                    } label: {
                        liveBannerRowContent(banner: banner, style: style, isHovered: isBannerHovered)
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .onHover { hovering in
                        isBannerHovered = hovering
                    }
                } else {
                    liveBannerRowContent(banner: banner, style: style, isHovered: false)
                }
            }
            .background(
                shape.fill(isBannerHovered && isInteractive ? style.hoverFill : style.fill)
            )
            .overlay(
                shape.stroke(isBannerHovered && isInteractive ? style.hoverBorder : style.border, lineWidth: 1)
            )
        } else {
            StatusBarResourceMonitorBanner(
                resourceMonitor: resourceMonitor,
                isExpanded: $isResourceBreakdownExpanded
            )
        }
    }

    private func liveBannerRowContent(
        banner: StatusBarLiveBanner,
        style: (dot: Color, fill: Color, hoverFill: Color, border: Color, hoverBorder: Color, pillText: Color, pillFill: Color),
        isHovered: Bool
    ) -> some View {
        HStack(spacing: 8) {
            ZStack {
                Circle()
                    .fill(style.dot.opacity(0.22))
                    .frame(width: 12, height: 12)
                Circle()
                    .fill(style.dot)
                    .frame(width: 6, height: 6)
            }

            Text(banner.title)
                .font(NotchTypography.rowPrimaryStrong)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 4)

            if let actionLabel = banner.actionLabel {
                Text(actionLabel)
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(isHovered ? PulsePalette.primaryText : style.pillText)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        Capsule()
                            .fill(style.pillFill)
                    )
                    .fixedSize()
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .contentShape(Rectangle())
    }

    private func triggerBannerAction(_ action: StatusBarBannerAction) {
        switch action {
        case .startDaemon:
            actions.onDaemonLifecycle()
        case .expandNotch:
            actions.onToggleNotch()
        case .none:
            break
        }
    }

    @ViewBuilder
    private var toastLayer: some View {
        if let message = store.toastMessage, !message.isEmpty {
            Text(message)
                .font(NotchTypography.rowPrimaryStrong)
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(2)
                .multilineTextAlignment(.center)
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
                .padding(.horizontal, 16)
                .padding(.bottom, 42)
                .transition(.opacity)
                .allowsHitTesting(false)
        }
    }

    private func bannerStyle(
        for tone: StatusBarBannerTone
    ) -> (dot: Color, fill: Color, hoverFill: Color, border: Color, hoverBorder: Color, pillText: Color, pillFill: Color) {
        switch tone {
        case .critical, .alertRed:
            return (
                dot: PulsePalette.coral,
                fill: PulsePalette.coral.opacity(0.11),
                hoverFill: PulsePalette.coral.opacity(0.17),
                border: PulsePalette.coral.opacity(0.26),
                hoverBorder: PulsePalette.coral.opacity(0.40),
                pillText: PulsePalette.coral,
                pillFill: PulsePalette.coral.opacity(0.16)
            )
        case .warning:
            return (
                dot: PulsePalette.amber,
                fill: PulsePalette.amber.opacity(0.10),
                hoverFill: PulsePalette.amber.opacity(0.16),
                border: PulsePalette.amber.opacity(0.24),
                hoverBorder: PulsePalette.amber.opacity(0.38),
                pillText: PulsePalette.amber,
                pillFill: PulsePalette.amber.opacity(0.16)
            )
        case .accent:
            return (
                dot: PulsePalette.sky,
                fill: PulsePalette.sky.opacity(0.10),
                hoverFill: PulsePalette.sky.opacity(0.16),
                border: PulsePalette.sky.opacity(0.25),
                hoverBorder: PulsePalette.sky.opacity(0.40),
                pillText: PulsePalette.sky,
                pillFill: PulsePalette.sky.opacity(0.16)
            )
        case .accentSubtle:
            return (
                dot: PulsePalette.sky,
                fill: Color.white.opacity(0.05),
                hoverFill: Color.white.opacity(0.085),
                border: PulsePalette.sky.opacity(0.18),
                hoverBorder: PulsePalette.sky.opacity(0.32),
                pillText: PulsePalette.sky,
                pillFill: PulsePalette.sky.opacity(0.12)
            )
        case .healthy:
            return (
                dot: PulsePalette.emerald,
                fill: PulsePalette.emerald.opacity(0.09),
                hoverFill: PulsePalette.emerald.opacity(0.14),
                border: PulsePalette.emerald.opacity(0.22),
                hoverBorder: PulsePalette.emerald.opacity(0.35),
                pillText: PulsePalette.emerald,
                pillFill: PulsePalette.emerald.opacity(0.14)
            )
        case .idle:
            return (
                dot: PulsePalette.secondaryText,
                fill: Color.white.opacity(0.04),
                hoverFill: Color.white.opacity(0.06),
                border: Color.white.opacity(0.085),
                hoverBorder: Color.white.opacity(0.12),
                pillText: PulsePalette.secondaryText,
                pillFill: Color.white.opacity(0.06)
            )
        }
    }

    // MARK: - Zone 3: 2×2 核心快捷卡片网格

    private var quickGridZone: some View {
        let expBadge = experienceBadge
        let guardBadge = safetyBadge
        let auditBadge = costAuditBadge

        let isDnd = store.isDoNotDisturbEnabled
        let dndSubtitle: String = {
            if isDnd {
                return "已暂隐 · 仍保留审批"
            }
            if busyWorkspaceCount > 0 {
                return "运行中 · \(busyWorkspaceCount) 个项目"
            }
            return store.windowFormFactor == .floatingWindow ? "悬浮窗条正常显示" : "灵动岛正常显示"
        }()

        let expRoute = Self.resolveExperienceRoute(for: store)
        let expIconTint: Color = {
            switch expRoute {
            case .unusedRulesCleanup(.unused):
                return PulsePalette.amber
            case .unusedRulesCleanup(.pendingReview),
                 .unusedRulesCleanup(.convertible),
                 .workflowRecommendation:
                return PulsePalette.sky
            case .unusedRulesCleanup, .experience:
                return PulsePalette.bodyText
            }
        }()

        return VStack(spacing: 8) {
            HStack(spacing: 8) {
                StatusBarQuickCard(
                    icon: isDnd ? "moon.fill" : "moon",
                    iconTint: isDnd ? PulsePalette.amber : PulsePalette.secondaryText,
                    title: isDnd ? "免打扰中" : "免打扰",
                    subtitle: dndSubtitle,
                    badgeText: isDnd ? "已开启" : "未开启",
                    badgeTint: isDnd ? PulsePalette.amber : PulsePalette.metaText,
                    badgeFill: isDnd ? PulsePalette.amber.opacity(0.16) : Color.white.opacity(0.055),
                    isPrimaryAccent: isDnd,
                    accentColor: PulsePalette.amber,
                    isMonospaceBadge: false,
                    iconRotationDegrees: isDnd ? 0 : -16,
                    iconScale: isDnd ? 1.04 : 0.96,
                    animateStateTransition: true,
                    action: actions.onToggleDoNotDisturb
                )

                StatusBarQuickCard(
                    icon: "square.stack.3d.up",
                    iconTint: expIconTint,
                    title: "规则与清理",
                    subtitle: experienceSubtitle,
                    badgeText: expBadge.text,
                    badgeTint: expBadge.tint,
                    badgeFill: expBadge.fill,
                    isPrimaryAccent: false,
                    isMonospaceBadge: false,
                    action: {
                        switch expRoute {
                        case .unusedRulesCleanup(let filter):
                            actions.onOpenUnusedRulesCleanup(filter)
                        case .workflowRecommendation(let playbookId):
                            actions.onOpenWorkflowRecommendation(playbookId)
                        case .experience:
                            actions.onOpenExperience()
                        }
                    }
                )
            }

            HStack(spacing: 8) {
                StatusBarQuickCard(
                    icon: "checkmark.shield",
                    iconTint: activePendingCount > 0 ? PulsePalette.amber : (isSafetyGuardActive ? PulsePalette.emerald : PulsePalette.secondaryText),
                    title: "安全拦截",
                    subtitle: "防浪费与命令拦截",
                    badgeText: guardBadge.text,
                    badgeTint: guardBadge.tint,
                    badgeFill: guardBadge.fill,
                    isPrimaryAccent: false,
                    isMonospaceBadge: false,
                    action: actions.onOpenRulesAndAudit
                )

                StatusBarQuickCard(
                    icon: "flame",
                    iconTint: PulsePalette.warn,
                    title: "消耗分析",
                    subtitle: "Token 消耗与耗时",
                    badgeText: auditBadge.text,
                    badgeTint: auditBadge.tint,
                    badgeFill: auditBadge.fill,
                    isPrimaryAccent: false,
                    isMonospaceBadge: false,
                    action: actions.onOpenCostAudit
                )
            }
        }
    }

    @MainActor
    static func performWindowFormFactorToggle(
        store: PulseStore,
        actions: StatusBarPopoverActions
    ) {
        if let customToggle = actions.onToggleWindowFormFactor {
            customToggle()
        } else {
            store.setWindowFormFactor(
                store.windowFormFactor == .notch ? .floatingWindow : .notch
            )
        }
    }

    // MARK: - Zone 4: 精简快捷列表

    private var quickListZone: some View {
        VStack(alignment: .leading, spacing: 2) {
            // 0. 显示形态快捷切换
            StatusBarMenuRow(
                id: "window_form_factor",
                icon: store.windowFormFactor == .floatingWindow ? "macwindow.on.rectangle" : "menubar.rectangle",
                title: "显示形态",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: {
                    HStack(spacing: 5) {
                        Text(store.windowFormFactor.title)
                            .font(NotchTypography.rowSecondaryMonoStrong)
                            .foregroundStyle(
                                store.windowFormFactor == .floatingWindow
                                    ? PulsePalette.sky
                                    : PulsePalette.bodyText
                            )
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule()
                                    .fill(
                                        store.windowFormFactor == .floatingWindow
                                            ? PulsePalette.sky.opacity(0.14)
                                            : Color.white.opacity(0.08)
                                    )
                            )
                        Image(systemName: "arrow.left.arrow.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(PulsePalette.tertiaryText)
                    }
                },
                action: {
                    Self.performWindowFormFactorToggle(store: store, actions: actions)
                }
            )

            // 1. 清空已结束任务
            StatusBarMenuRow(
                id: "clear_completed",
                icon: "eraser",
                title: "清空已结束任务",
                isDisabled: completedWorkspaceCount == 0,
                hoveredRowId: $hoveredRowId,
                trailing: {
                    Text(completedWorkspaceCount > 0 ? "\(completedWorkspaceCount)" : "暂无")
                        .font(NotchTypography.rowSecondaryMonoStrong)
                        .monospacedDigit()
                        .foregroundStyle(
                            completedWorkspaceCount > 0
                                ? PulsePalette.bodyText
                                : PulsePalette.metaText
                        )
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule()
                                .fill(Color.white.opacity(completedWorkspaceCount > 0 ? 0.08 : 0.035))
                        )
                },
                action: actions.onClearCompleted
            )

            // 2. 工具与运行
            StatusBarMenuRow(
                id: "data_sources",
                icon: "cable.connector",
                title: "工具与运行",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: {
                    HStack(spacing: 5) {
                        Text("\(listeningSourceCount) 个监听中")
                            .font(NotchTypography.rowSecondary)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.secondaryText)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(PulsePalette.tertiaryText)
                    }
                },
                action: actions.onOpenDataSources
            )

            // 3. 维护与诊断
            StatusBarMenuRow(
                id: "maintenance_toggle",
                icon: "wrench.and.screwdriver",
                title: "维护与诊断",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: {
                    Image(systemName: isMaintenanceExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PulsePalette.tertiaryText)
                },
                action: {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        isMaintenanceExpanded.toggle()
                    }
                }
            )

            if isMaintenanceExpanded {
                maintenanceSubList
                    .padding(.leading, 12)
                    .padding(.top, 2)
                    .padding(.bottom, 2)
            }
        }
    }

    private var maintenanceSubList: some View {
        VStack(alignment: .leading, spacing: 1) {
            StatusBarSubRow(
                id: "daemon_lifecycle",
                icon: store.isConnected ? "arrow.triangle.2.circlepath" : "play.circle",
                title: store.isConnected ? "重启后台服务" : "启动后台服务",
                isDisabled: store.isDaemonActionInFlight,
                hoveredRowId: $hoveredRowId,
                trailing: {
                    if store.isDaemonActionInFlight {
                        Text("处理中…")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.metaText)
                    }
                },
                action: actions.onDaemonLifecycle
            )

            StatusBarSubRow(
                id: "refresh_snapshot",
                icon: "arrow.clockwise",
                title: "立即刷新状态",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: { EmptyView() },
                action: actions.onRefresh
            )

            StatusBarSubRow(
                id: "reposition_notch",
                icon: "display",
                title: store.windowFormFactor == .floatingWindow ? "重置悬浮窗位置" : "重新定位灵动岛",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: { EmptyView() },
                action: actions.onRepositionNotch
            )

            StatusBarSubRow(
                id: "auto_retry",
                icon: "wifi.exclamationmark",
                title: "AI 断网报错自动重试",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: {
                    let count = store.autoRetryAudit.totalTriggeredCount
                    HStack(spacing: 4) {
                        Circle()
                            .fill(store.autoRetryEnabled ? PulsePalette.emerald : PulsePalette.tertiaryText)
                            .frame(width: 6, height: 6)
                        Text(
                            count > 0
                                ? (store.autoRetryEnabled ? "已开启 · \(count) 次" : "已关闭 · \(count) 次")
                                : (store.autoRetryEnabled ? "已开启" : "已关闭")
                        )
                        .font(NotchTypography.microBadgeMedium)
                        .monospacedDigit()
                        .foregroundStyle(store.autoRetryEnabled ? PulsePalette.emerald : PulsePalette.metaText)
                    }
                },
                action: actions.onToggleAutoRetry
            )

            StatusBarSubRow(
                id: "open_logs",
                icon: "folder",
                title: "查看运行日志文件夹",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: { EmptyView() },
                action: actions.onOpenLogsDirectory
            )

            StatusBarSubRow(
                id: "replay_onboarding",
                icon: "questionmark.bubble",
                title: "灵动岛引导",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: { EmptyView() },
                action: actions.onReplayOnboarding
            )

            StatusBarSubRow(
                id: "settings_tour",
                icon: "map",
                title: "功能导览",
                isDisabled: false,
                hoveredRowId: $hoveredRowId,
                trailing: { EmptyView() },
                action: actions.onOpenSettingsTour
            )
        }
    }

    // MARK: - Zone 5: 底部操作栏

    private var footerZone: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(Color.white.opacity(0.08))
                .frame(height: 0.5)

            HStack(spacing: 8) {
                Button {
                    actions.onOpenPreferences()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "gearshape")
                            .font(.system(size: 11, weight: .medium))
                        Text("偏好设置…")
                            .font(NotchTypography.rowPrimary)
                        Text("⌘,")
                            .font(NotchTypography.rowSecondaryMono)
                            .foregroundStyle(PulsePalette.metaText)
                    }
                    .foregroundStyle(hoveredRowId == "footer_prefs" ? PulsePalette.primaryText : PulsePalette.bodyText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.white.opacity(hoveredRowId == "footer_prefs" ? 0.08 : 0))
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    hoveredRowId = hovering ? "footer_prefs" : (hoveredRowId == "footer_prefs" ? nil : hoveredRowId)
                }

                Spacer(minLength: 0)

                Button {
                    actions.onQuit()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "power")
                            .font(.system(size: 11, weight: .medium))
                        Text("退出")
                            .font(NotchTypography.rowPrimary)
                        Text("⌘Q")
                            .font(NotchTypography.rowSecondaryMono)
                            .foregroundStyle(PulsePalette.metaText)
                    }
                    .foregroundStyle(hoveredRowId == "footer_quit" ? PulsePalette.coral : PulsePalette.secondaryText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.white.opacity(hoveredRowId == "footer_quit" ? 0.07 : 0))
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    hoveredRowId = hovering ? "footer_quit" : (hoveredRowId == "footer_quit" ? nil : hoveredRowId)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
        }
    }
}

// MARK: - Subcomponents

/// 独立隔离的资源监控条：仅订阅 `VigilResourceMonitor.snapshot`，
/// 避免每 1.5s 采样刷新把整张快捷设置面板与高度回测一起拖入重绘。
private struct StatusBarResourceMonitorBanner: View {
    let resourceMonitor: VigilResourceMonitor?
    @Binding var isExpanded: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        let snap = resourceMonitor?.snapshot
        let shape = RoundedRectangle(cornerRadius: StatusBarPopoverLayout.bannerCornerRadius, style: .continuous)
        let dotColor: Color = {
            switch snap?.loadLevel {
            case .light:
                return PulsePalette.emerald
            case .moderate:
                return PulsePalette.amber
            case .heavy:
                return PulsePalette.coral
            case nil:
                return PulsePalette.secondaryText
            }
        }()
        let cpuTint: Color = {
            switch snap?.loadLevel {
            case .moderate:
                return PulsePalette.amber
            case .heavy:
                return PulsePalette.coral
            case .light, nil:
                return PulsePalette.secondaryText
            }
        }()
        let memText = snap.map { VigilResourceSnapshot.formatMemory($0.totalMemoryBytes) } ?? "—"
        let cpuText = snap.map { VigilResourceSnapshot.formatCpu($0.totalCpuPercent, hasSample: $0.hasCpuSample) } ?? "—"

        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    ZStack {
                        Circle()
                            .fill(dotColor.opacity(0.22))
                            .frame(width: 12, height: 12)
                        Circle()
                            .fill(dotColor)
                            .frame(width: 6, height: 6)
                    }

                    Text(snap?.statusLabel ?? "后台轻载")
                        .font(NotchTypography.rowPrimaryStrong)
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    HStack(spacing: 4) {
                        Text("内存 \(memText)")
                            .font(NotchTypography.rowSecondaryMonoStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.primaryText)
                            .lineLimit(1)

                        Text("·")
                            .font(NotchTypography.rowSecondaryMono)
                            .foregroundStyle(PulsePalette.metaText)

                        Text("CPU \(cpuText)")
                            .font(NotchTypography.rowSecondaryMonoStrong)
                            .monospacedDigit()
                            .foregroundStyle(cpuTint)
                            .lineLimit(1)

                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(PulsePalette.tertiaryText)
                            .padding(.leading, 2)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                isHovered = hovering
            }

            if isExpanded {
                Rectangle()
                    .fill(Color.white.opacity(0.07))
                    .frame(height: 0.5)

                VStack(alignment: .leading, spacing: 5) {
                    breakdownRow(
                        label: "灵动岛界面 (App)",
                        memoryText: snap.map { VigilResourceSnapshot.formatMemory($0.app.memoryBytes) } ?? "—",
                        cpuText: snap.map { VigilResourceSnapshot.formatCpu($0.app.cpuPercent, hasSample: $0.hasCpuSample) } ?? "—"
                    )

                    if let daemon = snap?.daemon {
                        breakdownRow(
                            label: "后台守护进程 (Daemon)",
                            memoryText: VigilResourceSnapshot.formatMemory(daemon.memoryBytes),
                            cpuText: VigilResourceSnapshot.formatCpu(daemon.cpuPercent, hasSample: snap?.hasCpuSample ?? false)
                        )
                    } else {
                        HStack(spacing: 6) {
                            Text("后台守护进程 (Daemon)")
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)

                            Spacer(minLength: 6)

                            Text("未连接")
                                .font(NotchTypography.rowSecondaryMono)
                                .foregroundStyle(PulsePalette.metaText)
                        }
                    }

                    Text("活动监视器同口径 · 仅打开面板时采样")
                        .font(NotchTypography.microBadge)
                        .foregroundStyle(PulsePalette.metaText)
                        .padding(.top, 1)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
            }
        }
        .background(
            shape.fill(Color.white.opacity(isHovered ? 0.065 : 0.04))
        )
        .overlay(
            shape.stroke(Color.white.opacity(isHovered ? 0.14 : 0.085), lineWidth: 1)
        )
    }

    private func breakdownRow(
        label: String,
        memoryText: String,
        cpuText: String
    ) -> some View {
        HStack(spacing: 6) {
            Text(label)
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(1)

            Spacer(minLength: 6)

            HStack(spacing: 4) {
                Text(memoryText)
                    .font(NotchTypography.rowSecondaryMonoStrong)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.bodyText)

                Text("·")
                    .font(NotchTypography.rowSecondaryMono)
                    .foregroundStyle(PulsePalette.metaText)

                Text(cpuText)
                    .font(NotchTypography.rowSecondaryMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
            }
            .fixedSize(horizontal: true, vertical: false)
        }
    }
}

private struct StatusBarQuickCard: View {
    let icon: String
    let iconTint: Color
    let title: String
    let subtitle: String
    let badgeText: String
    let badgeTint: Color
    let badgeFill: Color
    let isPrimaryAccent: Bool
    var accentColor: Color = PulsePalette.sky
    let isMonospaceBadge: Bool
    var iconRotationDegrees: Double = 0
    var iconScale: CGFloat = 1.0
    var animateStateTransition: Bool = false
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: StatusBarPopoverLayout.cardCornerRadius, style: .continuous)
        let baseFill = isPrimaryAccent
            ? accentColor.opacity(isHovered ? 0.16 : 0.10)
            : Color.white.opacity(isHovered ? 0.085 : 0.045)
        let borderColor = isPrimaryAccent
            ? accentColor.opacity(isHovered ? 0.38 : 0.24)
            : Color.white.opacity(isHovered ? 0.16 : 0.085)
        let toggleAnimation: Animation? = (animateStateTransition && !reduceMotion)
            ? NotchMotion.dndToggleFeedback
            : nil

        Button(action: action) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .center, spacing: 4) {
                    Image(systemName: icon)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(iconTint)
                        .rotationEffect(.degrees(reduceMotion ? 0 : iconRotationDegrees))
                        .scaleEffect(reduceMotion ? 1.0 : iconScale)
                        .animation(toggleAnimation, value: isPrimaryAccent)

                    Spacer(minLength: 4)

                    Text(badgeText)
                        .font(isMonospaceBadge ? NotchTypography.microBadgeMonoStrong : NotchTypography.microBadge)
                        .monospacedDigit()
                        .foregroundStyle(badgeTint)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule()
                                .fill(badgeFill)
                        )
                        .lineLimit(1)
                }

                Spacer(minLength: 6)

                Text(title)
                    .font(NotchTypography.compactTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)

                Text(subtitle)
                    .font(NotchTypography.rowSecondary)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.top, 2)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .frame(height: StatusBarPopoverLayout.gridCardHeight)
            .background(
                shape
                    .fill(baseFill)
                    .animation(toggleAnimation, value: isPrimaryAccent)
            )
            .overlay(
                shape
                    .stroke(borderColor, lineWidth: 1)
                    .animation(toggleAnimation, value: isPrimaryAccent)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
    }
}

private struct StatusBarMenuRow<Trailing: View>: View {
    let id: String
    let icon: String
    let title: String
    let isDisabled: Bool
    @Binding var hoveredRowId: String?
    @ViewBuilder let trailing: () -> Trailing
    let action: () -> Void

    private var isHovered: Bool {
        !isDisabled && hoveredRowId == id
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(isDisabled ? PulsePalette.tertiaryText : PulsePalette.secondaryText)
                    .frame(width: 16, alignment: .center)

                Text(title)
                    .font(NotchTypography.rowPrimary)
                    .foregroundStyle(isDisabled ? PulsePalette.tertiaryText : PulsePalette.bodyText)
                    .lineLimit(1)

                Spacer(minLength: 6)

                trailing()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.075 : 0))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            guard !isDisabled else { return }
            if hovering {
                hoveredRowId = id
            } else if hoveredRowId == id {
                hoveredRowId = nil
            }
        }
    }
}

private struct StatusBarSubRow<Trailing: View>: View {
    let id: String
    let icon: String
    let title: String
    let isDisabled: Bool
    @Binding var hoveredRowId: String?
    @ViewBuilder let trailing: () -> Trailing
    let action: () -> Void

    private var isHovered: Bool {
        !isDisabled && hoveredRowId == id
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(isDisabled ? PulsePalette.tertiaryText : PulsePalette.metaText)
                    .frame(width: 14, alignment: .center)

                Text(title)
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(isDisabled ? PulsePalette.tertiaryText : PulsePalette.bodyText)
                    .lineLimit(1)

                Spacer(minLength: 6)

                trailing()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.07 : 0))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            guard !isDisabled else { return }
            if hovering {
                hoveredRowId = id
            } else if hoveredRowId == id {
                hoveredRowId = nil
            }
        }
    }
}
