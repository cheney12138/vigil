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
    case openExperience
    case openLegacyAudit
    case openImmuneReady
    case openUnusedRulesCleanup(RulesCleanupTopFilter)
    case none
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

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isMaintenanceExpanded: Bool
    @State private var isUpdateHovered = false
    @State private var isBannerHovered = false
    @State private var hoveredRowId: String?

    init(
        store: PulseStore,
        actions: StatusBarPopoverActions = StatusBarPopoverActions(),
        initialMaintenanceExpanded: Bool = false
    ) {
        self.store = store
        self.actions = actions
        _isMaintenanceExpanded = State(initialValue: initialMaintenanceExpanded)
    }

    // MARK: - Pure State Resolution (SSOT for UI & Unit Tests)

    static func resolveLiveBanner(for store: PulseStore) -> StatusBarLiveBanner {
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

        if store.unreadDistillCandidateCount > 0 {
            return StatusBarLiveBanner(
                title: "经验提取发现 \(store.unreadDistillCandidateCount) 条新规则",
                actionLabel: "去查看 ↗",
                tone: .accent,
                action: .openExperience
            )
        }

        if !store.legacyAssetAuditFindings.isEmpty {
            return StatusBarLiveBanner(
                title: "\(store.legacyAssetAuditFindings.count) 条存量规则待复检",
                actionLabel: "去查看 ↗",
                tone: .warning,
                action: .openLegacyAudit
            )
        }

        if !store.assetCandidates.isEmpty {
            return StatusBarLiveBanner(
                title: "经验提取 · \(store.assetCandidates.count) 条待审规则",
                actionLabel: "去审阅",
                tone: .accentSubtle,
                action: .openExperience
            )
        }

        let busyWorkspaces = store.workspaces.filter {
            $0.isBusy || $0.waves.contains(where: \.isRunning)
        }
        let redWorkspaces = busyWorkspaces.filter(\.hasVisibleRedAlert)
        if !redWorkspaces.isEmpty {
            return StatusBarLiveBanner(
                title: "需关注 · \(redWorkspaces.count) 个项目异常",
                actionLabel: "去查看 ↗",
                tone: .alertRed,
                action: .expandNotch
            )
        }

        if !busyWorkspaces.isEmpty {
            return StatusBarLiveBanner(
                title: "运行中 · \(busyWorkspaces.count) 个项目",
                actionLabel: "灵动岛 ↗",
                tone: .healthy,
                action: .expandNotch
            )
        }

        let immuneReadyCount = store.immuneReadyCount
        if immuneReadyCount > 0 && !store.isJitTriggerSnoozed(.immuneReady) {
            return StatusBarLiveBanner(
                title: "有 \(immuneReadyCount) 条保护规则已观察达标，可开启自动拦截",
                actionLabel: "查看",
                tone: .accentSubtle,
                action: .openImmuneReady,
                snoozeKind: .immuneReady
            )
        }

        if let ablation = store.contextAblationSnapshot, !store.isJitTriggerSnoozed(.unusedRules) {
            if ablation.zombieCount >= 3 && ablation.zombieEstimatedTokens >= 5_000 {
                let formattedK = formatTokenShortK(ablation.zombieEstimatedTokens)
                return StatusBarLiveBanner(
                    title: "发现 \(ablation.zombieCount) 个长期未用指令文件，可省约 \(formattedK) Token",
                    actionLabel: "查看",
                    tone: .accentSubtle,
                    action: .openUnusedRulesCleanup(.unused),
                    snoozeKind: .unusedRules
                )
            }
            if ablation.mechanicalCandidateCount >= 2 {
                return StatusBarLiveBanner(
                    title: "发现 \(ablation.mechanicalCandidateCount) 条可转为自动拦截的规则",
                    actionLabel: "查看",
                    tone: .accentSubtle,
                    action: .openUnusedRulesCleanup(.convertible),
                    snoozeKind: .unusedRules
                )
            }
        }

        let readySources = store.agentSources.filter {
            $0.monitoringEnabled && ($0.detectedOnDisk || $0.activeSessionCount > 0)
        }.count
        if readySources > 0 {
            return StatusBarLiveBanner(
                title: "运行中 · 监听 \(readySources) 个工具",
                actionLabel: "实时",
                tone: .idle,
                action: .none
            )
        }

        return StatusBarLiveBanner(
            title: "Vigil 就绪 · 等待任务",
            actionLabel: "待命",
            tone: .idle,
            action: .none
        )
    }

    private static func formatTokenShortK(_ tokens: Int) -> String {
        let k = Double(max(0, tokens)) / 1000.0
        if k >= 10 || abs(k - k.rounded()) < 0.05 {
            return "\(Int(k.rounded()))k"
        }
        return String(format: "%.1fk", k)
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
        store.workspaces.filter { $0.isBusy || $0.waves.contains(where: \.isRunning) }.count
    }

    private var completedWorkspaceCount: Int {
        store.workspaces.filter { !$0.isBusy }.count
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
    }

    static func resolveExperienceBadge(for store: PulseStore) -> (text: String, tint: Color, fill: Color) {
        if store.retrospectivePendingItemCount > 0 {
            return (
                "\(store.retrospectivePendingItemCount) 待审",
                PulsePalette.sky,
                PulsePalette.sky.opacity(0.16)
            )
        }
        if store.unreadDistillCandidateCount > 0 {
            return (
                "+\(store.unreadDistillCandidateCount) 新",
                PulsePalette.sky,
                PulsePalette.sky.opacity(0.16)
            )
        }
        if !store.assetCandidates.isEmpty {
            return (
                "\(store.assetCandidates.count) 待审",
                PulsePalette.bodyText,
                Color.white.opacity(0.08)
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
        if store.retrospectivePendingItemCount > 0 {
            return "项目复盘 · \(store.retrospectivePendingItemCount) 条待审"
        }
        if store.unreadDistillCandidateCount > 0 {
            return "有新规则待审阅"
        }
        if !store.assetCandidates.isEmpty {
            return "经验提取 · \(store.assetCandidates.count) 条待审"
        }
        if !store.pendingWorkflowRecommendations.isEmpty && !store.isJitTriggerSnoozed(.workflowRecommendation) {
            return "工作流建议 · 点击查看"
        }
        if store.activeDistilledRuleCount > 0 {
            return "项目复盘 · 已启用 \(store.activeDistilledRuleCount) 条"
        }
        return "项目深度复盘 · 已启用规则"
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

    // MARK: - Zone 2: 动态状态 / 新发现提示条

    private var liveBannerZone: some View {
        let banner = Self.resolveLiveBanner(for: store)
        let style = bannerStyle(for: banner.tone)
        let isInteractive = banner.action != .none
        let shape = RoundedRectangle(cornerRadius: StatusBarPopoverLayout.bannerCornerRadius, style: .continuous)

        return Group {
            if let snoozeKind = banner.snoozeKind, isInteractive {
                jitSnoozableBannerContent(
                    banner: banner,
                    style: style,
                    snoozeKind: snoozeKind,
                    isHovered: isBannerHovered
                )
            } else if isInteractive {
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

    private func jitSnoozableBannerContent(
        banner: StatusBarLiveBanner,
        style: (dot: Color, fill: Color, hoverFill: Color, border: Color, hoverBorder: Color, pillText: Color, pillFill: Color),
        snoozeKind: JitTriggerKind,
        isHovered: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                triggerBannerAction(banner.action)
            } label: {
                HStack(alignment: .top, spacing: 8) {
                    ZStack {
                        Circle()
                            .fill(style.dot.opacity(0.22))
                            .frame(width: 12, height: 12)
                        Circle()
                            .fill(style.dot)
                            .frame(width: 6, height: 6)
                    }
                    .padding(.top, 3)

                    Text(banner.title)
                        .font(NotchTypography.rowPrimaryStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                isBannerHovered = hovering
            }

            HStack(spacing: 6) {
                Spacer(minLength: 0)

                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        store.dismissJitTrigger(snoozeKind)
                    }
                } label: {
                    Text("忽略 7 天")
                        .font(NotchTypography.microBadge)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            Capsule()
                                .fill(Color.white.opacity(0.06))
                        )
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()

                Button {
                    triggerBannerAction(banner.action)
                } label: {
                    Text(banner.actionLabel ?? "查看")
                        .font(NotchTypography.rowSecondaryStrong)
                        .foregroundStyle(isHovered ? PulsePalette.primaryText : style.pillText)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(
                            Capsule()
                                .fill(style.pillFill)
                        )
                        .fixedSize()
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
    }

    private func triggerBannerAction(_ action: StatusBarBannerAction) {
        switch action {
        case .startDaemon:
            actions.onDaemonLifecycle()
        case .expandNotch:
            actions.onToggleNotch()
        case .openExperience:
            actions.onOpenExperience()
        case .openLegacyAudit:
            actions.onOpenLegacyAudit()
        case .openImmuneReady:
            actions.onOpenImmuneReady()
        case .openUnusedRulesCleanup(let filter):
            actions.onOpenUnusedRulesCleanup(filter)
        case .none:
            break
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
        let columns = [
            GridItem(.flexible(), spacing: 8),
            GridItem(.flexible(), spacing: 8),
        ]

        let expBadge = experienceBadge
        let guardBadge = safetyBadge
        let auditBadge = costAuditBadge

        let notchSubtitle: String = {
            if store.isExpanded {
                return "已展开"
            }
            if busyWorkspaceCount > 0 {
                return "运行中 · \(busyWorkspaceCount) 个项目"
            }
            return "当前空闲"
        }()

        return LazyVGrid(columns: columns, spacing: 8) {
            StatusBarQuickCard(
                icon: "macwindow.on.rectangle",
                iconTint: PulsePalette.sky,
                title: store.isExpanded ? "收起灵动岛" : "展开灵动岛",
                subtitle: notchSubtitle,
                badgeText: toggleNotchShortcutLabel,
                badgeTint: PulsePalette.sky,
                badgeFill: PulsePalette.sky.opacity(0.14),
                isPrimaryAccent: true,
                isMonospaceBadge: true,
                action: actions.onToggleNotch
            )

            let hasPendingWorkflowRec = store.retrospectivePendingItemCount == 0
                && store.unreadDistillCandidateCount == 0
                && store.assetCandidates.isEmpty
                && store.legacyAssetAuditFindings.isEmpty
                && !store.isJitTriggerSnoozed(.workflowRecommendation)
            let firstRecommendedPlaybookId = hasPendingWorkflowRec
                ? store.pendingWorkflowRecommendations.first?.id
                : nil

            StatusBarQuickCard(
                icon: "square.stack.3d.up",
                iconTint: (store.unreadDistillCandidateCount > 0 || firstRecommendedPlaybookId != nil)
                    ? PulsePalette.sky
                    : PulsePalette.bodyText,
                title: "规则与经验",
                subtitle: experienceSubtitle,
                badgeText: expBadge.text,
                badgeTint: expBadge.tint,
                badgeFill: expBadge.fill,
                isPrimaryAccent: false,
                isMonospaceBadge: false,
                action: {
                    if let playbookId = firstRecommendedPlaybookId {
                        actions.onOpenWorkflowRecommendation(playbookId)
                    } else {
                        actions.onOpenExperience()
                    }
                }
            )

            StatusBarQuickCard(
                icon: "checkmark.shield",
                iconTint: activePendingCount > 0 ? PulsePalette.amber : (isSafetyGuardActive ? PulsePalette.emerald : PulsePalette.secondaryText),
                title: "安全拦截",
                subtitle: "命令拦截与审批记录",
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
                title: "省时防浪费",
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

    // MARK: - Zone 4: 精简快捷列表

    private var quickListZone: some View {
        VStack(alignment: .leading, spacing: 2) {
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

            // 2. AI 工具接入
            StatusBarMenuRow(
                id: "data_sources",
                icon: "cable.connector",
                title: "AI 工具接入",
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
                title: "重新定位灵动岛",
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
                    HStack(spacing: 4) {
                        Circle()
                            .fill(store.autoRetryEnabled ? PulsePalette.emerald : PulsePalette.tertiaryText)
                            .frame(width: 6, height: 6)
                        Text(store.autoRetryEnabled ? "已开启" : "已关闭")
                            .font(NotchTypography.microBadgeMedium)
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

private struct StatusBarQuickCard: View {
    let icon: String
    let iconTint: Color
    let title: String
    let subtitle: String
    let badgeText: String
    let badgeTint: Color
    let badgeFill: Color
    let isPrimaryAccent: Bool
    let isMonospaceBadge: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: StatusBarPopoverLayout.cardCornerRadius, style: .continuous)
        let baseFill = isPrimaryAccent
            ? PulsePalette.sky.opacity(isHovered ? 0.16 : 0.10)
            : Color.white.opacity(isHovered ? 0.085 : 0.045)
        let borderColor = isPrimaryAccent
            ? PulsePalette.sky.opacity(isHovered ? 0.38 : 0.24)
            : Color.white.opacity(isHovered ? 0.16 : 0.085)

        Button(action: action) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .center, spacing: 4) {
                    Image(systemName: icon)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(iconTint)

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
            .background(shape.fill(baseFill))
            .overlay(shape.stroke(borderColor, lineWidth: 1))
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
