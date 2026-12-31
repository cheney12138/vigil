import SwiftUI
import Foundation

// ============================================================================
// ExpandedDrawerView — 展开态：项目工作台（宽 580 × 高度随内容自适应 240–540）
//
// 信息层级（从上到下，全部面向用户语言，不出现任何内部工程术语）：
//   1. 顶栏（DrawerHeaderView）：品牌 Logo + 项目 Tab + 视图切换 / 收起
//   2. 焦点任务卡（WaveCard）：有在跑任务时并列展示所有活跃波次，全部空闲时取最新一条。
//   3. 交互置顶（v0.9）：有待处理的权限确认 / 问答请求时，交互卡钉在滚动内容最顶部。
//   4. 兜底：未连接 / 空会话引导（含一键复制启动命令）+ 底部 toast 浮层。
//
// 向后兼容：连接旧版 daemon（没有 workspaces）时，自动回落原来的 sessions 渲染。
//
// 高度自适应：本文件用 PreferenceKey 实测「顶栏 / ScrollView 内部内容」
// 两段真实高度，加总后回调 `store.updateDesiredExpandedHeight`，
// 面板顶边不动、只伸缩底边 —— 一轮任务时 ≈350pt，展开文件明细自然长高，
// 多轮长会话到 540pt 封顶后内部滚动，永远不留底部纯黑空洞。
//
// macOS 26 避坑：全文件不使用 `.compositingGroup()` 与 `.blur(...)`；
// 所有动效只用 `.opacity` + `.spring(...)`。
// ============================================================================

/// ScrollView 内部 VStack 的自然内容高度（不受可视高度压缩）。
private struct DrawerScrollContentHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

/// 纵向滚动边界布尔态：仅在跨越顶/底阈值时变化，避免滚动过程中逐帧触发整树重绘。
private struct DrawerVerticalScrollEdgeState: Equatable {
    var canScrollUp: Bool = false
    var canScrollDown: Bool = false
}

/// macOS 14 兜底用可视视口高度与内容边界 PreferenceKey（macOS 15+ 走原生 `.onScrollGeometryChange`）。
private struct DrawerScrollViewportHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private struct DrawerScrollBounds: Equatable {
    var minY: CGFloat = 0
    var maxY: CGFloat = 0
}

private struct DrawerScrollBoundsKey: PreferenceKey {
    static let defaultValue = DrawerScrollBounds()
    static func reduce(value: inout DrawerScrollBounds, nextValue: () -> DrawerScrollBounds) {
        value = nextValue()
    }
}

/// 顶栏 + 分隔线实测高度。
private struct DrawerHeaderHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

/// 首帧尚未完成测量时的顶栏兜底高度。
private let drawerHeaderHeightFallback: CGFloat = 28

private struct DrawerHeightAndFocusModifier: ViewModifier {
    let showHeaderBar: Bool
    let topInset: CGFloat
    let onAppearAction: () -> Void
    let onDisappearAction: () -> Void
    let onHeaderHeightChange: (CGFloat) -> Void
    let onContentHeightChange: (CGFloat) -> Void
    let onShowHeaderBarChange: () -> Void
    let onTopInsetChange: () -> Void

    func body(content: Content) -> some View {
        content
            .onAppear(perform: onAppearAction)
            .onDisappear(perform: onDisappearAction)
            .onChange(of: showHeaderBar) { _, _ in onShowHeaderBarChange() }
            .onChange(of: topInset) { _, _ in onTopInsetChange() }
            .onPreferenceChange(DrawerHeaderHeightKey.self, perform: onHeaderHeightChange)
            .onPreferenceChange(DrawerScrollContentHeightKey.self, perform: onContentHeightChange)
    }
}

private struct VigilDrawerVisibleKey: EnvironmentKey {
    static let defaultValue: Bool = true
}

extension EnvironmentValues {
    var vigilDrawerVisible: Bool {
        get { self[VigilDrawerVisibleKey.self] }
        set { self[VigilDrawerVisibleKey.self] = newValue }
    }
}

/// 单张 `WaveCard` 槽位独立的 Scheme A 检查面板状态（改动 / 执行步骤 / 清单）。
/// 只有读取 `slotState.activePanel` 的那个 `WaveCard` 会订阅变更；
/// 点击「清单」不会失效 `ExpandedDrawerView.body` 或任何兄弟 `WaveCard`。
@MainActor
@Observable
final class SchemeASlotPanelState {
    var activePanel: SchemeAInspectorPanel?
}

/// 稳定槽位状态容器（故意不标记为 `@Observable`，仅按 `slotId` 惰性返回稳定引用）。
@MainActor
final class SchemeAPanelSlotStore {
    private var slots: [String: SchemeASlotPanelState] = [:]

    func slotState(for slotId: String) -> SchemeASlotPanelState {
        if let existing = slots[slotId] {
            return existing
        }
        let created = SchemeASlotPanelState()
        slots[slotId] = created
        return created
    }

    func resetAll(removeEntries: Bool = true) {
        for slot in slots.values where slot.activePanel != nil {
            slot.activePanel = nil
        }
        if removeEntries {
            slots.removeAll()
        }
    }

    var cachedSlotCount: Int {
        slots.count
    }
}

struct ExpandedDrawerView: View {
    let store: PulseStore
    let metrics: NotchMetrics
    let onCollapse: () -> Void
    var topInsetOverride: CGFloat? = nil
    var horizontalEarInset: CGFloat = NotchShape.expandedEarWidth
    var titleBarDragEnabled: Bool = false
    var onTitleBarDoubleClick: (() -> Void)? = nil
    var onTitleBarPressStarted: (() -> Void)? = nil
    var onTitleBarDragStarted: (() -> Void)? = nil
    var onTitleBarDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)? = nil
    var onTitleBarDragEnded: (() -> Void)? = nil

    private static let drawerCommand = "npm run replay -- daemon --llm auto"
    /// 灵动岛高度有限：旧版会话视图只展示最近 4 轮，更早的收敛成一行提示。
    private static let maxVisibleTurns = 4

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var measuredContentHeight: CGFloat = 0
    @State private var measuredHeaderHeight: CGFloat = drawerHeaderHeightFallback
    @State private var heightReportTask: Task<Void, Never>?
    @State private var selectedExternalTaskId: String? = nil
    @State private var inspectingRootExternalTask: Bool = false
    @State private var lastAppliedFocusWorkspaceId: String? = nil
    @State private var showManualDaemonCommand: Bool = false
    @State private var frozenInteractionsForCollapse: [InteractionRequest] = []
    /// 展开会话内按稳定槽位托管 Scheme A 检查面板（改动 / 执行步骤 / 清单），
    /// 避免 wave.id 随工具步/轮次/编排形态切换时丢失用户已点开的面板，
    /// 并通过独立槽位 `@Observable` 引用隔离失效范围。
    @State private var schemeAPanelSlotStore = SchemeAPanelSlotStore()

    /// 展开态内容需要避开屏幕顶部的物理刘海（尽量贴紧刘海下缘，不留多余黑带）。
    private var topInset: CGFloat {
        if let topInsetOverride { return topInsetOverride }
        return metrics.hasNotch ? max(10, metrics.notchHeight + 2) : 12
    }

    /// 展开态读取实时未过期交互队列；一旦进入收起态（`isExpanded == false`），
    /// 冻结展示收起前一帧的交互快照直到收起弹簧落稳，彻底杜绝「审批卡先消失 → 下方任务卡上移 → 灵动岛再回缩」的错拍。
    nonisolated static func displayedInteractions(
        liveAlive: [InteractionRequest],
        frozenForCollapse: [InteractionRequest],
        isExpanded: Bool
    ) -> [InteractionRequest] {
        isExpanded ? liveAlive : frozenForCollapse
    }

    private var liveAliveInteractions: [InteractionRequest] {
        store.pendingInteractions.filter { !$0.isExpired() }
    }

    private var liveInteractionLayoutKey: String {
        let alive = liveAliveInteractions
        guard !alive.isEmpty else { return "" }
        let workspaceId = store.selectedWorkspace?.id ?? ""
        return workspaceId + "|" + alive.map(\.requestId).joined(separator: ",")
    }

    private var effectiveInteractions: [InteractionRequest] {
        Self.displayedInteractions(
            liveAlive: liveAliveInteractions,
            frozenForCollapse: frozenInteractionsForCollapse,
            isExpanded: store.isExpanded
        )
    }

    private var interactionLayoutKey: String {
        let alive = effectiveInteractions
        guard !alive.isEmpty else { return "" }
        let workspaceId = store.selectedWorkspace?.id ?? ""
        return workspaceId + "|" + alive.map(\.requestId).joined(separator: ",")
    }

    private var smoothTopInsertTransition: AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .opacity.combined(with: .scale(scale: 0.98, anchor: .top))
    }

    /// 空闲空态且顶栏无任何项目标签 / 清理按钮 / 沉淀角标 / 交互审批 / 新手引导时，
    /// 直接折叠掉空白的 `DrawerHeaderView`（省去 28pt 顶栏 + 4pt 顶距），
    /// 并把收起按钮 `^` 优雅收进空态卡片右侧，彻底消除刘海下方的纯黑空带。
    nonisolated static func shouldRenderDrawerHeader(
        hasWorkspaces: Bool,
        hasClearableCompletedWorkspaces: Bool,
        hasLegacyMultiSessionSwitcher: Bool,
        unreadDistillCandidateCount: Int,
        hasActiveInteractions: Bool,
        hasActiveOnboarding: Bool,
        isShowingEmptyState: Bool
    ) -> Bool {
        if !isShowingEmptyState {
            return true
        }
        return hasWorkspaces
            || hasClearableCompletedWorkspaces
            || hasLegacyMultiSessionSwitcher
            || unreadDistillCandidateCount > 0
            || hasActiveInteractions
            || hasActiveOnboarding
    }

    private var isShowingLegacySessionFallback: Bool {
        store.selectedWorkspace == nil
            && Self.shouldRenderLegacySessionFallback(
                selectedWorkspace: store.selectedWorkspace,
                selectedSession: store.selectedSession,
                hasModernWorkspaceProtocol: store.notchState != nil
            )
            && store.selectedSession != nil
    }

    private var isShowingEmptyState: Bool {
        store.selectedWorkspace == nil && !isShowingLegacySessionFallback
    }

    /// 仅当顶部确实存在 `ExternalTaskRequirementStrip`（或选中了子单节点）时才将需求编号/标题作为 banner 上下文传给主卡去重；
    /// 独立无子树的单条外部任务顶部不渲染需求条，此时返回 `(nil, nil)` 以保留卡片自身的 `↗` 看板直达按钮与无头标识。
    static func resolvedSingleWaveBannerContext(
        showsExternalTaskStrip: Bool,
        activeIssueNode: ExternalTaskNode?,
        showMultiItemContextHeader: Bool,
        primaryWaves: [WorkWave],
        remoteNodes: [ExternalTaskNode],
        requirement: ExternalTaskContext?
    ) -> (identifier: String?, title: String?) {
        if let activeIssueNode {
            return (activeIssueNode.identifier, activeIssueNode.title)
        }
        guard showsExternalTaskStrip else {
            return (nil, nil)
        }
        if showMultiItemContextHeader {
            return (nil, nil)
        }
        if primaryWaves.count == 1,
           remoteNodes.isEmpty,
           let req = requirement,
           let reqId = Self.nonEmptyTrimmed(req.identifier),
           let waveId = Self.nonEmptyTrimmed(primaryWaves[0].externalTask?.identifier),
           reqId.caseInsensitiveCompare(waveId) == .orderedSame {
            return (req.identifier, req.title)
        }
        return (nil, nil)
    }

    /// 外接无刘海屏在隐藏顶栏时顶边已有 `topInset = 12pt`，不再叠 2pt，确保四边严格等距 12pt。
    nonisolated static func contentTopPadding(showHeaderBar: Bool, hasNotch: Bool) -> CGFloat {
        if showHeaderBar { return 8 }
        return hasNotch ? 2 : 0
    }

    /// 计算展开态期望总高并钳位至 `[minExpandedHeight, maxExpandedHeight]`。
    nonisolated static func resolvedDesiredExpandedHeight(
        topInset: CGFloat,
        shouldRenderHeaderBar: Bool,
        measuredHeaderHeight: CGFloat,
        measuredContentHeight: CGFloat,
        hasNotch: Bool
    ) -> CGFloat {
        let effectiveHeaderHeight: CGFloat = shouldRenderHeaderBar ? measuredHeaderHeight : 0
        let fallbackTotal: CGFloat = shouldRenderHeaderBar ? 168 : (hasNotch ? 128 : 100)
        let total: CGFloat = measuredContentHeight > 0
            ? topInset + effectiveHeaderHeight + measuredContentHeight
            : fallbackTotal
        return min(
            max(total, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
    }

    private var shouldRenderHeaderBar: Bool {
        if titleBarDragEnabled {
            return true
        }
        return Self.shouldRenderDrawerHeader(
            hasWorkspaces: !store.displayWorkspaces.isEmpty,
            hasClearableCompletedWorkspaces: store.hasClearableCompletedWorkspaces,
            hasLegacyMultiSessionSwitcher: store.workspaces.isEmpty && store.notchState == nil && store.topLevelSessions.count > 1,
            unreadDistillCandidateCount: store.unreadDistillCandidateCount,
            hasActiveInteractions: !effectiveInteractions.isEmpty,
            hasActiveOnboarding: store.activeOnboardingStep != nil,
            isShowingEmptyState: isShowingEmptyState
        )
    }

    // MARK: - Body

    var body: some View {
        let drawerWidth = metrics.expandedSize.width
        let showHeaderBar = shouldRenderHeaderBar
        VStack(spacing: 0) {
            if showHeaderBar {
                if titleBarDragEnabled {
                    DrawerHeaderView(
                        store: store,
                        onCollapse: onCollapse,
                        horizontalEarInset: horizontalEarInset,
                        titleBarDragEnabled: true,
                        onTitleBarDoubleClick: onTitleBarDoubleClick,
                        onTitleBarPressStarted: onTitleBarPressStarted,
                        onTitleBarDragStarted: onTitleBarDragStarted,
                        onTitleBarDragMoved: onTitleBarDragMoved,
                        onTitleBarDragEnded: onTitleBarDragEnded
                    )
                        .frame(width: drawerWidth, alignment: .leading)
                        .clipped()
                        .background(sectionHeightReader(DrawerHeaderHeightKey.self))
                        .padding(.top, topInset)
                        .overlay(alignment: .top) {
                            Capsule(style: .continuous)
                                .fill(Color.white.opacity(0.18))
                                .frame(width: 32, height: 3)
                                .padding(.top, max(3, (topInset - 3) * 0.5))
                                .allowsHitTesting(false)
                        }
                        .background {
                            WindowShadeDragRegionView(
                                triggerOnSingleClick: store.floatingBarExpandGesture == .singleClick,
                                triggerGesture: store.floatingBarExpandGesture,
                                onTrigger: { onTitleBarDoubleClick?() },
                                onPressStarted: onTitleBarPressStarted,
                                onDragStarted: onTitleBarDragStarted,
                                onDragMoved: onTitleBarDragMoved,
                                onDragEnded: onTitleBarDragEnded
                            )
                        }
                } else {
                    DrawerHeaderView(
                        store: store,
                        onCollapse: onCollapse,
                        horizontalEarInset: horizontalEarInset,
                        titleBarDragEnabled: false,
                        onTitleBarDoubleClick: onTitleBarDoubleClick,
                        onTitleBarPressStarted: onTitleBarPressStarted,
                        onTitleBarDragStarted: onTitleBarDragStarted,
                        onTitleBarDragMoved: onTitleBarDragMoved,
                        onTitleBarDragEnded: onTitleBarDragEnded
                    )
                        .frame(width: drawerWidth, alignment: .leading)
                        .clipped()
                        .background(sectionHeightReader(DrawerHeaderHeightKey.self))
                }
            }

            DrawerVerticalScrollContainer(
                store: store,
                drawerWidth: drawerWidth,
                hideBottomPill: store.isExpanded && store.toastMessage != nil
            ) {
                VStack(alignment: .leading, spacing: 8) {
                    if let step = store.activeOnboardingStep,
                       step == .keyboardShortcuts || !hasVisibleFocusWaveCard {
                        OnboardingCoachmarkBubble(
                            step: step,
                            pointerEdge: .none,
                            onSkip: {
                                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                    store.dismissOnboardingGuide()
                                }
                            },
                            onNext: {
                                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                    store.advanceOnboardingStep()
                                }
                            }
                        )
                        .transition(smoothTopInsertTransition)
                    }

                    // v0.9：交互请求永远置顶 —— 按当前项目隔离；跨项目待审批收敛为一行轻量切换条。
                    interactionsSection

                    if let workspace = store.selectedWorkspace {
                        // 干预告警不再独立成卡：它内嵌在焦点任务卡里（见 WaveCard.alertStrip）。
                        wavesSection(for: workspace)
                    } else if Self.shouldRenderLegacySessionFallback(
                        selectedWorkspace: store.selectedWorkspace,
                        selectedSession: store.selectedSession,
                        hasModernWorkspaceProtocol: store.notchState != nil
                    ), let session = store.selectedSession {
                        SessionSummaryCard(session: session)
                        // 旧版 daemon（没有 workspaces）没有波次卡可内嵌：
                        // 同样只用一行紧凑告警条，绝不摆半屏大红卡。
                        if session.liveState.isBusy,
                           let guidance = session.projection.steeringGuidance,
                           let reason = compactAlertReason(guidance, session: session) {
                            CompactAlertStrip(
                                reason: reason,
                                isCritical: guidance.decision.isUrgent,
                                steeringPrompt: guidance.steeringPrompt,
                                onCopy: { prompt in
                                    store.copyToClipboard(prompt, toast: "纠偏指令已复制 ✓")
                                }
                            )
                        }
                        turnsSection(for: session)
                    } else {
                        emptyState
                    }
                }
                // NotchShape 左右外耳各占 expandedEarWidth(10pt)，外圆角 20pt - 卡片圆角 14pt = 6pt 同心边距，三边严格等距 6pt；浮窗模式无外耳时用 14pt 保持 552pt 内容宽。
                .padding(.horizontal, horizontalEarInset > 0 ? (horizontalEarInset + 6) : 14)
                .padding(.top, Self.contentTopPadding(showHeaderBar: showHeaderBar, hasNotch: metrics.hasNotch))
                .padding(.bottom, 8)
                .frame(width: drawerWidth, alignment: .leading)
                .clipped()
                .animation(
                    (!reduceMotion && store.isExpanded && store.visualExpanded) ? NotchMotion.contentResize : nil,
                    value: interactionLayoutKey
                )
                .background {
                    if titleBarDragEnabled {
                        // 抽屉主体空白留白与非按钮卡片头部区域原生穿透拖窗（triggerGesture: .hover 保证单击正文绝不误收起，按钮 100% 原生直达）。
                        WindowShadeDragRegionView(
                            triggerOnSingleClick: false,
                            triggerGesture: .hover,
                            onTrigger: {},
                            onPressStarted: onTitleBarPressStarted,
                            onDragStarted: onTitleBarDragStarted,
                            onDragMoved: onTitleBarDragMoved,
                            onDragEnded: onTitleBarDragEnded
                        )
                    }
                }
                .background(sectionHeightReader(DrawerScrollContentHeightKey.self))
            }
        }
        .padding(.top, titleBarDragEnabled ? 0 : topInset)
        .frame(width: drawerWidth, alignment: .top)
        .frame(maxHeight: .infinity, alignment: .top)
        .clipped()
        .environment(\.vigilDrawerVisible, store.isExpanded && !store.isAnimatingExpansion)
        .overlay(alignment: .bottom) {
            toastLayer
                .animation(
                    (!reduceMotion && store.isExpanded && store.visualExpanded) ? NotchMotion.contentResize : nil,
                    value: store.toastMessage
                )
        }
        .animation(
            (!reduceMotion && store.isExpanded && store.visualExpanded) ? NotchMotion.contentResize : nil,
            value: store.activeOnboardingStep
        )
        .modifier(DrawerHeightAndFocusModifier(
            showHeaderBar: showHeaderBar,
            topInset: topInset,
            onAppearAction: {
                if store.isExpanded {
                    frozenInteractionsForCollapse = liveAliveInteractions
                    reportDesiredHeightImmediatelyIfAllowed()
                }
                consumePendingExternalTaskFocus()
                triggerOnboardingIfNeeded()
            },
            onDisappearAction: {
                heightReportTask?.cancel()
                heightReportTask = nil
                schemeAPanelSlotStore.resetAll()
            },
            onHeaderHeightChange: { height in
                guard height > 0, abs(height - measuredHeaderHeight) >= 0.5 else { return }
                measuredHeaderHeight = height
                reportDesiredHeightImmediatelyIfAllowed()
            },
            onContentHeightChange: { height in
                guard abs(height - measuredContentHeight) >= 0.5 else { return }
                measuredContentHeight = height
                reportDesiredHeightImmediatelyIfAllowed()
            },
            onShowHeaderBarChange: {
                reportDesiredHeightImmediatelyIfAllowed()
            },
            onTopInsetChange: {
                reportDesiredHeightImmediatelyIfAllowed()
            }
        ))
        .onChange(of: store.isExpanded) { _, expanded in
            if expanded {
                frozenInteractionsForCollapse = liveAliveInteractions
                reportDesiredHeightImmediatelyIfAllowed()
            } else if !store.visualExpanded && !store.isAnimatingExpansion {
                frozenInteractionsForCollapse = []
                schemeAPanelSlotStore.resetAll()
            }
        }
        .onChange(of: liveInteractionLayoutKey) { _, _ in
            if store.isExpanded {
                frozenInteractionsForCollapse = liveAliveInteractions
            }
        }
        .onChange(of: store.visualExpanded) { _, expanded in
            if expanded {
                triggerOnboardingIfNeeded()
            } else if !store.isExpanded && !store.isAnimatingExpansion {
                frozenInteractionsForCollapse = []
                schemeAPanelSlotStore.resetAll()
            }
        }
        .onChange(of: store.selectedWorkspace?.waves.map(\.id) ?? []) { _, _ in
            triggerOnboardingIfNeeded()
        }
        .onChange(of: store.activeOnboardingStep) { _, _ in
            scheduleDesiredHeightReport()
        }
        .onChange(of: store.pendingExternalTaskFocusId) { _, newValue in
            if newValue != nil {
                consumePendingExternalTaskFocus()
            }
        }
        .onChange(of: store.selectedWorkspaceId) { _, newWorkspaceId in
            inspectingRootExternalTask = false
            schemeAPanelSlotStore.resetAll()
            if store.pendingExternalTaskFocusId != nil {
                consumePendingExternalTaskFocus()
            } else if lastAppliedFocusWorkspaceId == newWorkspaceId {
                lastAppliedFocusWorkspaceId = nil
            } else {
                lastAppliedFocusWorkspaceId = nil
                selectedExternalTaskId = nil
            }
        }
        .onChange(of: selectedExternalTaskId) { _, _ in
            inspectingRootExternalTask = false
            schemeAPanelSlotStore.resetAll()
        }
        .onChange(of: store.isAnimatingExpansion) { _, animating in
            if !animating {
                if !store.isExpanded && !store.visualExpanded {
                    frozenInteractionsForCollapse = []
                    schemeAPanelSlotStore.resetAll()
                }
                scheduleDesiredHeightReport()
            }
        }
    }

    private func consumePendingExternalTaskFocus() {
        guard let focusTaskId = store.pendingExternalTaskFocusId else { return }
        let trimmedFocus = focusTaskId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedFocus.isEmpty else {
            store.pendingExternalTaskFocusId = nil
            return
        }
        if let workspace = store.selectedWorkspace,
           let req = workspace.externalTaskRequirement,
           let tree = req.issueTree {
            let focusedWaves = workspace.waves.filter { store.isWaveFocused($0, in: workspace) }
            let visibleTree = tree.filter { store.isIssueNodeFocused($0, in: focusedWaves, workspace: workspace) }
            let subIssues = ExternalTaskRequirementStrip.subIssueNodes(from: visibleTree, req: req)
            if let matched = subIssues.first(where: {
                $0.id == trimmedFocus || $0.identifier.caseInsensitiveCompare(trimmedFocus) == .orderedSame
            }) {
                selectedExternalTaskId = matched.id
            } else {
                selectedExternalTaskId = nil
            }
        } else {
            selectedExternalTaskId = nil
        }
        lastAppliedFocusWorkspaceId = store.selectedWorkspaceId
        inspectingRootExternalTask = false
        store.pendingExternalTaskFocusId = nil
    }

    private var hasVisibleFocusWaveCard: Bool {
        guard let workspace = store.selectedWorkspace else {
            return false
        }
        let focusedWaves = workspace.externalTaskRequirement != nil
            ? workspace.waves.filter { store.isWaveFocused($0, in: workspace) }
            : workspace.waves
        if let selectedId = selectedExternalTaskId,
           let req = workspace.externalTaskRequirement,
           let tree = req.issueTree {
            let visibleTree = tree.filter { store.isIssueNodeFocused($0, in: focusedWaves, workspace: workspace) }
            let subIssues = ExternalTaskRequirementStrip.subIssueNodes(from: visibleTree, req: req)
            if let activeIssueNode = subIssues.first(where: { $0.id == selectedId }) {
                return focusedWaves.contains { ExternalTaskWaveMatcher.wave($0, matches: activeIssueNode) }
            }
        }
        return !focusedWaves.isEmpty
    }

    private func triggerOnboardingIfNeeded() {
        guard store.visualExpanded, hasVisibleFocusWaveCard else { return }
        store.triggerOnboardingIfEligible(hasWaveCard: true)
    }

    // MARK: - 高度自适应

    /// 静默测高：只在背后量尺寸，不占布局、不拦截点击。
    private func sectionHeightReader<K: PreferenceKey>(_ key: K.Type) -> some View where K.Value == CGFloat {
        GeometryReader { proxy in
            Color.clear.preference(key: key, value: proxy.size.height)
        }
    }

    /// 仅在展开意图形态下回写期望高度；一旦 `isExpanded` 翻为 `false` 即刻于第 0 帧冻结，
    /// 避免在 `NotchPanelController` 尚未启动收起动画的 1 帧空档里触发 `contentResize` 与 `panelCollapse` 抢帧。
    nonisolated static func shouldReportDesiredHeight(isExpanded: Bool) -> Bool {
        isExpanded
    }

    /// 在展开态 / 展开途中同步提交测高，避免经 `Task` 滞后 1~2 帧导致外框和内部审批卡动画脱节；
    /// 一旦进入收起意图立即冻结高度，防止与收起弹簧抢帧或底部跳动。
    private func reportDesiredHeightImmediatelyIfAllowed() {
        heightReportTask?.cancel()
        heightReportTask = nil
        guard Self.shouldReportDesiredHeight(isExpanded: store.isExpanded) else { return }
        reportDesiredHeight()
    }

    /// 合并同一布局周期的高度回调；仅在展开态及展开动画期间实时刷新真实内容高度，
    /// 避免短内容先按旧高度撑大再回缩，同时在收起期间严格冻结。
    private func scheduleDesiredHeightReport() {
        heightReportTask?.cancel()
        heightReportTask = Task { @MainActor in
            guard Self.shouldReportDesiredHeight(isExpanded: store.isExpanded) else { return }
            reportDesiredHeight()
        }
    }

    /// 把「顶栏 + 内容 + 上下间距」的真实总高回调给 store。
    /// 无论单卡还是空态引导，均以真实测量高度严丝合缝贴底，不再被过大下限撑出黑边。
    private func reportDesiredHeight() {
        // 注意：DrawerScrollContentHeightKey 挂在 .padding(.top/.bottom) 之后，
        // measuredContentHeight 已含上下内边距，绝不能再重复叠加。
        let clamped = Self.resolvedDesiredExpandedHeight(
            topInset: topInset,
            shouldRenderHeaderBar: shouldRenderHeaderBar,
            measuredHeaderHeight: measuredHeaderHeight,
            measuredContentHeight: measuredContentHeight,
            hasNotch: metrics.hasNotch
        )
        MainActor.assumeIsolated {
            store.updateDesiredExpandedHeight(clamped)
        }
    }

    // MARK: - 交互审批隔离与跨项目轻量切换条

    @ViewBuilder
    private var interactionsSection: some View {
        let alive = effectiveInteractions
        if !alive.isEmpty {
            if let selectedWorkspace = store.selectedWorkspace {
                let partitioned = partitionInteractions(alive, selectedWorkspace: selectedWorkspace)
                if !partitioned.otherRequests.isEmpty {
                    crossProjectInteractionStrip(otherRequests: partitioned.otherRequests)
                        .transition(smoothTopInsertTransition)
                }
                if !partitioned.currentRequests.isEmpty {
                    InteractionPromptCard(store: store, requests: partitioned.currentRequests)
                        .transition(smoothTopInsertTransition)
                }
            } else {
                InteractionPromptCard(store: store, requests: alive)
                    .transition(smoothTopInsertTransition)
            }
        }
    }

    private func partitionInteractions(
        _ alive: [InteractionRequest],
        selectedWorkspace: WorkspaceSummary
    ) -> (currentRequests: [InteractionRequest], otherRequests: [InteractionRequest]) {
        let visibleWorkspaceIds = Set(store.displayWorkspaces.map(\.id))
        var currentRequests: [InteractionRequest] = []
        var otherRequests: [InteractionRequest] = []
        for req in alive {
            if let owner = store.owningWorkspace(for: req),
               visibleWorkspaceIds.contains(owner.id) {
                if owner.id == selectedWorkspace.id {
                    currentRequests.append(req)
                } else {
                    otherRequests.append(req)
                }
            } else {
                // 找不到归属工作区或归属工作区当前不在顶栏展示时，留在当前视图直接弹出审批卡，避免遗漏或陷入死锁。
                currentRequests.append(req)
            }
        }
        return (currentRequests, otherRequests)
    }

    private func crossProjectInteractionStrip(otherRequests: [InteractionRequest]) -> some View {
        let targetRequest = otherRequests[0]
        let otherLabel = crossProjectInteractionLabel(for: otherRequests)

        return Button {
            jumpToInteractionWorkspace(for: targetRequest)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "hand.raised.circle.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PulsePalette.amber)

                Text("其他项目有 \(otherRequests.count) 项待审批（\(otherLabel)）")
                    .font(NotchTypography.rowSecondary)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.amber)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 2) {
                    Text("去查看")
                        .font(NotchTypography.microBadgeMedium)
                    Image(systemName: "arrow.up.forward")
                        .font(.system(size: 8, weight: .semibold))
                }
                .foregroundStyle(PulsePalette.amber)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(PulsePalette.amber.opacity(0.14))
                )
                .fixedSize()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(PulsePalette.silkElevatedFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(PulsePalette.amber.opacity(0.22), lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .help("切换到待审批所在项目（\(otherLabel)）并立即处理")
    }

    private func crossProjectInteractionLabel(for requests: [InteractionRequest]) -> String {
        var seen = Set<String>()
        var names: [String] = []
        for req in requests {
            let candidate: String
            if let owner = store.owningWorkspace(for: req) {
                let raw = owner.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
                if !raw.isEmpty, raw.lowercased() != "workdir" {
                    candidate = raw
                } else {
                    candidate = Self.nonEmptyTrimmed(owner.externalTaskRequirement?.rootIdentifier)
                        ?? Self.nonEmptyTrimmed(owner.externalTaskRequirement?.identifier)
                        ?? "其他项目"
                }
            } else {
                let raw = req.displayProjectName.trimmingCharacters(in: .whitespacesAndNewlines)
                candidate = (!raw.isEmpty && raw.lowercased() != "workdir") ? raw : "其他项目"
            }
            if seen.insert(candidate).inserted {
                names.append(candidate)
            }
        }
        if names.isEmpty { return "其他项目" }
        if names.count > 2 {
            return "\(names.prefix(2).joined(separator: "、")) 等"
        }
        return names.joined(separator: "、")
    }

    private func jumpToInteractionWorkspace(for request: InteractionRequest) {
        guard let targetWorkspace = store.owningWorkspace(for: request) else { return }
        guard store.displayWorkspaces.contains(where: { $0.id == targetWorkspace.id }) else { return }
        store.focusedInteractionRequestId = request.requestId
        if let matchedTaskId = matchingExternalTaskId(for: request, in: targetWorkspace) {
            store.pendingExternalTaskFocusId = matchedTaskId
        } else {
            selectedExternalTaskId = nil
        }
        store.selectWorkspace(targetWorkspace.id)
    }

    private func matchingExternalTaskId(
        for request: InteractionRequest,
        in workspace: WorkspaceSummary
    ) -> String? {
        guard let tree = workspace.externalTaskRequirement?.issueTree, !tree.isEmpty else {
            return nil
        }
        let sid = request.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sid.isEmpty, sid.lowercased() != "unknown" {
            for wave in workspace.waves {
                let matchesWave = wave.primarySessionId == sid
                    || wave.workers.contains(where: { $0.sessionId == sid })
                if matchesWave,
                   let task = wave.externalTask,
                   let node = tree.first(where: {
                       $0.id == task.issueId
                           || (!((task.identifier ?? "").isEmpty)
                               && $0.identifier.caseInsensitiveCompare(task.identifier ?? "") == .orderedSame)
                   }) {
                    return node.id
                }
            }
        }
        let project = request.displayProjectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !project.isEmpty, project.lowercased() != "workdir",
           let node = tree.first(where: { !$0.identifier.isEmpty && project.localizedCaseInsensitiveContains($0.identifier) }) {
            return node.id
        }
        return nil
    }

    /// 为展开抽屉里的 `WaveCard` 计算稳定槽位 ID，隔离执行期 `wave.id` 抖动
    /// （如 `:latest` → `:turn-N`、`wave:single` ↔ `wave:orchestrated` ↔ `wave:parallel`）。
    nonisolated static func stableWaveCardSlotIds(
        for waves: [WorkWave],
        workspaceId: String,
        externalTaskId: String?
    ) -> [String] {
        let scope = "\(workspaceId)::\(externalTaskId ?? "all")"
        if waves.count <= 1 {
            return ["\(scope)::primary"]
        }
        var counts: [String: Int] = [:]
        var usedKeys: Set<String> = []
        return waves.enumerated().map { index, wave in
            let baseKey: String
            if let identifier = wave.externalTask?.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
               !identifier.isEmpty {
                baseKey = identifier.lowercased()
            } else if let issueId = wave.externalTask?.issueId.trimmingCharacters(in: .whitespacesAndNewlines),
                      !issueId.isEmpty {
                baseKey = issueId
            } else {
                let sessionId = wave.primarySessionId.trimmingCharacters(in: .whitespacesAndNewlines)
                baseKey = sessionId.isEmpty ? "slot-\(index)" : sessionId
            }
            var occurrence = counts[baseKey, default: 0]
            var uniqueKey = occurrence == 0 ? baseKey : "\(baseKey)#\(occurrence)"
            while usedKeys.contains(uniqueKey) {
                occurrence += 1
                uniqueKey = "\(baseKey)#\(occurrence)"
            }
            counts[baseKey] = occurrence + 1
            usedKeys.insert(uniqueKey)
            return "\(scope)::\(uniqueKey)"
        }
    }

    private func schemeAPanelBinding(for slotId: String) -> Binding<SchemeAInspectorPanel?> {
        let slotState = schemeAPanelSlotStore.slotState(for: slotId)
        return Binding(
            get: { slotState.activePanel },
            set: { slotState.activePanel = $0 }
        )
    }

    // MARK: - 当下焦点任务卡（灵动岛只聚焦实时或最新一轮）

    /// 任务区主结构：
    /// - 有在跑任务时并列展示所有 `runningWaves`；
    /// - 全部空闲时只展示最新刚刚结束的那 1 张焦点卡（历史回放留给未来桌面 GUI）。
    private func wavesSection(for workspace: WorkspaceSummary) -> some View {
        let issueTree = workspace.externalTaskRequirement?.issueTree ?? []
        let focusedWaves = workspace.externalTaskRequirement != nil
            ? workspace.waves.filter { store.isWaveFocused($0, in: workspace) }
            : workspace.waves
        let visibleTree = issueTree.filter { store.isIssueNodeFocused($0, in: focusedWaves, workspace: workspace) }
        let subIssueTabs: [ExternalTaskNode] = workspace.externalTaskRequirement.map { req in
            ExternalTaskRequirementStrip.subIssueNodes(from: visibleTree, req: req)
        } ?? []
        let activeIssueNode: ExternalTaskNode? = selectedExternalTaskId.flatMap { selectedId in
            subIssueTabs.first(where: { $0.id == selectedId })
        }
        let primaryWaves: [WorkWave]
        let remoteNodes: [ExternalTaskNode]
        if let activeIssueNode {
            primaryWaves = Self.resolveSelectedSubIssueWaves(
                focusedWaves: focusedWaves,
                activeIssueNode: activeIssueNode
            )
            remoteNodes = []
        } else if workspace.externalTaskRequirement != nil {
            let resolved = Self.resolveAllTabExternalTaskDisplay(
                focusedWaves: focusedWaves,
                subIssueTabs: subIssueTabs
            )
            primaryWaves = resolved.waves
            remoteNodes = resolved.remoteNodes
        } else {
            let runningWaves = focusedWaves.filter(\.isRunning)
            primaryWaves = runningWaves.isEmpty ? Array(focusedWaves.prefix(1)) : runningWaves
            remoteNodes = []
        }
        let workspaceConflicts = workspace.fileConflicts ?? []
        // 只要工作区处于忙碌态且存在并发文件撞车（含跨 Agent 异构碰撞），即在顶部挂出可操作的防撞横幅，
        // 同时通过 suppressFileConflictGuardrail 抑制卡片内重复提醒。
        let showWorkspaceConflictBanner = workspace.hasActiveFileConflict
        let showParentChildSubIssueStrip: Bool = {
            guard let req = workspace.externalTaskRequirement else { return false }
            return ExternalTaskRequirementStrip.shouldShowSubIssueStrip(visibleTree: visibleTree, req: req)
        }()
        let overviewModel: ExternalTaskOverviewTreeModel? = {
            guard let req = workspace.externalTaskRequirement,
                  showParentChildSubIssueStrip,
                  activeIssueNode == nil else {
                return nil
            }
            return ExternalTaskOverviewTreeModel.build(
                req: req,
                visibleTree: visibleTree,
                focusedWaves: focusedWaves
            )
        }()
        let showAllOverviewTreeCard = overviewModel != nil && !inspectingRootExternalTask
        let inspectedParentWave: WorkWave? = (inspectingRootExternalTask && activeIssueNode == nil)
            ? overviewModel?.parentWave
            : nil

        return VStack(alignment: .leading, spacing: 8) {
            if let req = workspace.externalTaskRequirement {
                ExternalTaskRequirementStrip(
                    req: req,
                    waves: focusedWaves,
                    visibleTree: visibleTree,
                    displayedWave: inspectedParentWave ?? overviewModel?.parentWave ?? primaryWaves.first,
                    selectedIssueId: $selectedExternalTaskId,
                    onSelectAll: {
                        inspectingRootExternalTask = false
                    },
                    onOpenURL: { urlString in
                        store.openExternalURL(urlString)
                    }
                )
            }

            if showWorkspaceConflictBanner {
                let focusableSessionIds = FileConflictBanner.focusableSessionIds(
                    for: workspaceConflicts,
                    in: workspace,
                    sessions: store.sessions
                )
                FileConflictBanner(
                    conflicts: workspaceConflicts,
                    activeConflictPrompt: workspace.activeConflictPrompt,
                    workspaceCwd: workspace.cwd,
                    onCopyPrompt: { prompt in
                        store.copyToClipboard(prompt, toast: "冲突协调指令已复制 ✓")
                    },
                    onOpenFile: { filePath in
                        openConflictFile(filePath, in: workspace)
                    },
                    onFocusSession: { sessionId in
                        focusConflictSession(sessionId, in: workspace)
                    },
                    focusableSessionIds: focusableSessionIds,
                    onIsolateWorktree: {
                        let conflictFiles = workspaceConflicts.map(\.filePath)
                        let slug = workspaceConflicts.first?.fileName
                            .replacingOccurrences(of: ".", with: "-")
                            ?? workspace.projectName
                        store.createIsolatedWorktree(
                            repoRoot: workspace.worktreeMeta?.mainRepoRoot ?? workspace.cwd,
                            projectName: workspace.projectName,
                            branchSlug: slug,
                            goal: primaryWaves.first?.userPrompt,
                            conflictingFiles: conflictFiles
                        )
                    },
                    isIsolatingWorktree: store.worktreeBusyPaths.contains(
                        workspace.worktreeMeta?.mainRepoRoot ?? workspace.cwd
                    )
                )
            }

            if showAllOverviewTreeCard, let req = workspace.externalTaskRequirement {
                ExternalTaskAllOverviewTreeCard(
                    store: store,
                    workspace: workspace,
                    req: req,
                    visibleTree: visibleTree,
                    focusedWaves: focusedWaves,
                    onSelectSubIssue: { nodeId in
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            selectedExternalTaskId = nodeId
                            inspectingRootExternalTask = false
                        }
                    },
                    onInspectParentWave: {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            inspectingRootExternalTask = true
                        }
                    }
                )
            } else if let inspectedParentWave, let overviewModel {
                VStack(alignment: .leading, spacing: 6) {
                    parentOverviewBackBar(
                        identifier: overviewModel.rootIdentifier,
                        title: overviewModel.rootTitle
                    )
                    let runtimeFallbacks = Self.resolvedRuntimeFallbacks(
                        for: inspectedParentWave,
                        in: workspace,
                        isPrimaryWave: true
                    )
                    WaveCard(
                        store: store,
                        wave: inspectedParentWave,
                        isFocusCard: true,
                        alertBannerFallback: runtimeFallbacks.alertBanner,
                        guidanceFallback: runtimeFallbacks.guidance,
                        workspaceFileConflicts: workspace.isBusy ? workspaceConflicts : nil,
                        workspaceConflictPrompt: workspace.isBusy ? workspace.activeConflictPrompt : nil,
                        suppressFileConflictGuardrail: showWorkspaceConflictBanner,
                        allowsOnboardingBubble: true,
                        externalTaskBannerIdentifier: overviewModel.rootIdentifier,
                        externalTaskBannerTitle: overviewModel.rootTitle,
                        hasExternalTaskRequirementRail: true,
                        externalActiveSchemeAPanel: schemeAPanelBinding(for: "\(workspace.id)::parent")
                    )
                }
            } else if primaryWaves.isEmpty && remoteNodes.isEmpty {
                if let activeIssueNode, let req = workspace.externalTaskRequirement {
                    ExternalTaskRemoteNodeCard(
                        store: store,
                        workspace: workspace,
                        req: req,
                        node: activeIssueNode,
                        onOpenURL: { urlString in
                            store.openExternalURL(urlString)
                        }
                    )
                } else {
                    emptyWavesHint
                }
            } else {
                let showsExternalTaskStrip: Bool = {
                    guard let req = workspace.externalTaskRequirement else { return false }
                    return ExternalTaskRequirementStrip.shouldShowSubIssueStrip(visibleTree: visibleTree, req: req)
                        || primaryWaves.first?.externalTask == nil
                }()
                let showMultiItemContextHeader = activeIssueNode == nil
                    && workspace.externalTaskRequirement != nil
                    && ((primaryWaves.count + remoteNodes.count) > 1 || subIssueTabs.count >= 2)
                let activeBannerContext = Self.resolvedSingleWaveBannerContext(
                    showsExternalTaskStrip: showsExternalTaskStrip,
                    activeIssueNode: activeIssueNode,
                    showMultiItemContextHeader: showMultiItemContextHeader,
                    primaryWaves: primaryWaves,
                    remoteNodes: remoteNodes,
                    requirement: workspace.externalTaskRequirement
                )
                let primarySlotIds = Self.stableWaveCardSlotIds(
                    for: primaryWaves,
                    workspaceId: workspace.id,
                    externalTaskId: activeIssueNode?.id
                )
                let keyedPrimaryWaves = Array(primaryWaves.enumerated()).map { item in
                    (slotId: primarySlotIds[item.offset], offset: item.offset, wave: item.element)
                }
                ForEach(keyedPrimaryWaves, id: \.slotId) { item in
                    // 仅运行中的焦点卡才允许回落继承工作区级运行时告警 / 纠偏建议；
                    // 已确定性收口完成（!isRunning）的卡片绝不继承同工作区其他会话或残留的 stalled 告警。
                    let runtimeFallbacks = Self.resolvedRuntimeFallbacks(
                        for: item.wave,
                        in: workspace,
                        isPrimaryWave: item.offset == 0
                    )
                    WaveCard(
                        store: store,
                        wave: item.wave,
                        isFocusCard: true,
                        alertBannerFallback: runtimeFallbacks.alertBanner,
                        guidanceFallback: runtimeFallbacks.guidance,
                        workspaceFileConflicts: workspace.isBusy ? workspaceConflicts : nil,
                        workspaceConflictPrompt: workspace.isBusy ? workspace.activeConflictPrompt : nil,
                        suppressFileConflictGuardrail: showWorkspaceConflictBanner,
                        allowsOnboardingBubble: item.offset == 0,
                        externalTaskBannerIdentifier: activeBannerContext.identifier,
                        externalTaskBannerTitle: activeBannerContext.title,
                        hasExternalTaskRequirementRail: showsExternalTaskStrip,
                        externalActiveSchemeAPanel: schemeAPanelBinding(for: item.slotId)
                    )
                }
                if let req = workspace.externalTaskRequirement, !remoteNodes.isEmpty {
                    ForEach(remoteNodes, id: \.id) { node in
                        ExternalTaskRemoteNodeCard(
                            store: store,
                            workspace: workspace,
                            req: req,
                            node: node,
                            showCompactContextHeader: showMultiItemContextHeader,
                            onOpenURL: { urlString in
                                store.openExternalURL(urlString)
                            }
                        )
                    }
                }
            }
        }
    }

    private func parentOverviewBackBar(identifier: String?, title: String) -> some View {
        HStack(spacing: 8) {
            Button {
                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                    inspectingRootExternalTask = false
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 10, weight: .semibold))
                    Text("返回父子总览")
                        .font(NotchTypography.rowSecondary)
                }
                .foregroundStyle(PulsePalette.bodyText)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(TopologyOLED.backBtnFill)
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if let identifier, !identifier.isEmpty {
                Text(identifier)
                    .font(NotchTypography.rowSecondaryMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .fixedSize()
            }

            Text(title)
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.metaText)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 4)
        }
        .padding(.horizontal, 10)
    }

    private static func nonEmptyTrimmed(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func openConflictFile(_ filePath: String, in workspace: WorkspaceSummary) {
        let trimmedPath = filePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPath.isEmpty else { return }
        if let target = FileDiffReader.resolveInspectableFileURL(cwd: workspace.cwd, filePath: trimmedPath) {
            guard FileManager.default.fileExists(atPath: target.url.path) else {
                store.showToast("未找到文件：\(target.url.lastPathComponent)")
                return
            }
            if let appName = FileEditorLauncher.openFile(
                target.url,
                preferredAgentType: workspace.agentTypes.first
            ) {
                store.showToast("已在 \(appName) 打开 \(target.url.lastPathComponent)")
            }
            return
        }
        if workspace.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           trimmedPath.hasPrefix("/"),
           FileManager.default.fileExists(atPath: trimmedPath) {
            let url = URL(fileURLWithPath: trimmedPath)
            if let appName = FileEditorLauncher.openFile(
                url,
                preferredAgentType: workspace.agentTypes.first
            ) {
                store.showToast("已在 \(appName) 打开 \(url.lastPathComponent)")
            }
            return
        }
        store.showToast("未找到可打开的文件：\(fileName(trimmedPath))")
    }

    private func focusConflictSession(_ sessionId: String, in workspace: WorkspaceSummary) {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        store.selectSession(trimmed)
        let matchedSession = store.sessions.first(where: { $0.sessionId == trimmed })
        let matchedWorker = workspace.waves.flatMap(\.workers).first(where: { $0.sessionId == trimmed })
        let agentType = matchedSession?.agentType
            ?? matchedWorker?.agentType
            ?? workspace.agentTypes.first
            ?? "antigravity"
        let projectName = matchedSession?.projectName ?? workspace.projectName
        let cwd = matchedSession?.cwd ?? workspace.cwd
        store.activateSessionPanel(
            sessionIds: [trimmed],
            projectName: projectName,
            cwd: cwd,
            agentType: agentType,
            terminal: matchedSession?.terminal
        )
    }

    private static let maxAllTabExternalTaskItems = 6

    /// 选中单个子任务胶囊时：有在跑只看最新运行中，全结束只看最新 1 轮。
    static func resolveSelectedSubIssueWaves(
        focusedWaves: [WorkWave],
        activeIssueNode: ExternalTaskNode
    ) -> [WorkWave] {
        let matchedWaves = focusedWaves.filter { ExternalTaskWaveMatcher.wave($0, matches: activeIssueNode) }
        let matchedRunning = matchedWaves.filter(\.isRunning)
        return matchedRunning.isEmpty
            ? Array(matchedWaves.prefix(1))
            : Array(matchedRunning.prefix(1))
    }

    /// 外部任务需求聚合态「全部」页签：
    /// - 展示所有不同子单的最新 1 张本地卡片（运行中排在已收口前面，不再隐藏已收口子单或截断为 1 张）；
    /// - 若 `subIssueTabs` 中存在本机尚无 wave 的可见子单，按胶囊顺序补齐远端轻量卡；
    /// - 整体最多展示 6 项，避免极端大型需求树撑爆抽屉。
    static func resolveAllTabExternalTaskDisplay(
        focusedWaves: [WorkWave],
        subIssueTabs: [ExternalTaskNode]
    ) -> (waves: [WorkWave], remoteNodes: [ExternalTaskNode]) {
        let running = focusedWaves.filter(\.isRunning)
        let settled = focusedWaves.filter { !$0.isRunning }
        let ordered = running + settled
        let waveLimit = min(max(4, subIssueTabs.count), maxAllTabExternalTaskItems)
        let waves = distinctExternalTaskFocusWaves(in: ordered, limit: waveLimit)
        let remainingSlots = max(0, maxAllTabExternalTaskItems - waves.count)
        let remoteNodes: [ExternalTaskNode]
        if remainingSlots == 0 {
            remoteNodes = []
        } else {
            let unmatched = subIssueTabs.filter { node in
                !waves.contains { ExternalTaskWaveMatcher.wave($0, matches: node) }
            }
            remoteNodes = Array(unmatched.prefix(remainingSlots))
        }
        return (waves, remoteNodes)
    }

    /// 外部任务需求聚合工作区：按子任务标识（忽略大小写）去重，每个子任务只保留排在最前的最新一轮。
    private static func distinctExternalTaskFocusWaves(in waves: [WorkWave], limit: Int) -> [WorkWave] {
        guard !waves.isEmpty, limit > 0 else { return [] }
        var seenTasks = Set<String>()
        var picked: [WorkWave] = []
        for wave in waves {
            let ident = wave.externalTask?.identifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let issueId = wave.externalTask?.issueId.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let rawKey = !ident.isEmpty ? ident : issueId
            let dedupKey = rawKey.isEmpty ? "single" : rawKey.lowercased()
            if seenTasks.insert(dedupKey).inserted {
                picked.append(wave)
                if picked.count >= limit { break }
            }
        }
        return picked
    }

    /// 仅运行中的焦点卡才可继承工作区级或跨波次运行时告警/纠偏建议；
    /// 已确定性收口完成的波次直接返回 `(nil, nil)`，杜绝「✓ 本轮已完成」卡片挂红条。
    static func resolvedRuntimeFallbacks(
        for wave: WorkWave,
        in workspace: WorkspaceSummary,
        isPrimaryWave: Bool
    ) -> (alertBanner: String?, guidance: SteeringGuidance?) {
        guard wave.isRunning else { return (nil, nil) }
        return (
            isPrimaryWave ? alertFallbackText(in: workspace) : nil,
            workspace.steeringGuidance ?? latestGuidance(in: workspace)
        )
    }

    /// 最新一波的干预建议（仅限活跃运行中的波次，避免历史已结束波次的告警冒泡到当前卡）。
    private static func latestGuidance(in workspace: WorkspaceSummary) -> SteeringGuidance? {
        for wave in workspace.waves where wave.isRunning {
            if let guidance = wave.steeringGuidance { return guidance }
        }
        return nil
    }

    /// 默认只渲染一张焦点卡，所以运行态「全项目唯一一条告警」可由活跃卡承担展示：
    /// 仅当工作区处于忙碌态或存在运行中波次时才读取，绝不把已结束/历史波次告警挂到已完成卡上。
    private static func alertFallbackText(in workspace: WorkspaceSummary) -> String? {
        if workspace.isBusy || workspace.waves.contains(where: \.isRunning) {
            if let banner = readableWaveText(workspace.activeAlertBanner ?? "") { return banner }
        }
        for wave in workspace.waves where wave.isRunning {
            if let banner = readableWaveText(wave.activeAlertBanner ?? "") { return banner }
        }
        return nil
    }

    /// 仅在旧版 daemon（未下发 `notchState` / `workspaces`）且会话确实存在有效轮次或运行态时，
    /// 才回落到旧版 `SessionSummaryCard`；现代 daemon 在全部任务清理/空闲时统一进入玉守闲适空态。
    nonisolated static func shouldRenderLegacySessionFallback(
        selectedWorkspace: WorkspaceSummary?,
        selectedSession: LiveSessionSnapshot?,
        hasModernWorkspaceProtocol: Bool
    ) -> Bool {
        guard selectedWorkspace == nil, !hasModernWorkspaceProtocol, let session = selectedSession else {
            return false
        }
        return session.liveState.isBusy
            || !session.projection.turns.isEmpty
            || !session.projection.episodes.isEmpty
    }

    private var emptyWavesHint: some View {
        IdleYushouStageCard(
            title: "项目已接入 · 等待新任务",
            subtitle: "AI 在当前项目开始执行后，任务进度与改动会自动呈现",
            isVisible: store.isExpanded
        )
    }

    // MARK: - 紧凑告警 & 最近任务轮次（旧版 daemon 会话视图回落）

    /// 旧版 daemon（没有 workspaces / 波次卡）时的告警原因：优先用干预建议里的具体文案，
    /// 其次按会话生命体征兜底；什么都没有就返回 nil（零占位，绝不摆一张半屏大红卡）。
    private func compactAlertReason(
        _ guidance: SteeringGuidance,
        session: LiveSessionSnapshot
    ) -> String? {
        if let headline = readableWaveText(guidance.headline) { return headline }
        if let detail = readableWaveText(guidance.detail) { return detail }
        if session.liveState == .waitingUser { return "等待你确认操作" }
        if session.liveState == .stalled { return "当前步骤长时间无响应" }
        return nil
    }

    private func turnsSection(for session: LiveSessionSnapshot) -> some View {
        let projection = session.projection
        let turns = projection.turns
        let episodes = projection.episodes
        let visibleTurns = Array(turns.reversed().prefix(Self.maxVisibleTurns))
        let visibleEpisodes = Array(episodes.enumerated().reversed().prefix(Self.maxVisibleTurns))

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 5) {
                Text("最近任务轮次")
                    .font(NotchTypography.sectionHeader)
                    .foregroundStyle(PulsePalette.primaryText)
                Spacer(minLength: 6)
                if !turns.isEmpty {
                    Text("展示最新 \(visibleTurns.count) / 共 \(turns.count) 轮")
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .fixedSize()
                } else if !episodes.isEmpty {
                    Text("展示最新 \(visibleEpisodes.count) / 共 \(episodes.count) 个阶段")
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .fixedSize()
                }
            }

            if !turns.isEmpty {
                ForEach(visibleTurns) { turn in
                    TurnCard(store: store, session: session, turn: turn)
                }
                if turns.count > Self.maxVisibleTurns {
                    foldedHint("已折叠更早的 \(turns.count - Self.maxVisibleTurns) 轮历史 · 完整时间线留待桌面端查看")
                }
            } else if !episodes.isEmpty {
                // 向后兼容：老版本 daemon 只发阶段，不发轮次。
                ForEach(visibleEpisodes, id: \.element.id) { item in
                    EpisodeCard(
                        store: store,
                        session: session,
                        episode: item.element,
                        ordinal: item.offset + 1
                    )
                }
                if episodes.count > Self.maxVisibleTurns {
                    foldedHint("已折叠更早的 \(episodes.count - Self.maxVisibleTurns) 个阶段 · 完整时间线留待桌面端查看")
                }
            } else {
                HStack(spacing: 6) {
                    Image(systemName: "hourglass")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(PulsePalette.tertiaryText)
                    Text("AI 开始工作后，这里会实时记录每一步进展")
                        .font(NotchTypography.rowSecondaryRegular)
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(drawerCardBackground(radius: 10))
            }
        }
    }

    private func foldedHint(_ text: String) -> some View {
        Text(text)
            .font(NotchTypography.rowSecondary)
            .monospacedDigit()
            .foregroundStyle(PulsePalette.metaText)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.top, 1)
    }

    // MARK: - 兜底引导 & 浮层

    @ViewBuilder
    private var emptyState: some View {
        if store.isConnected {
            connectedEmptyCard
        } else {
            disconnectedCard
        }
    }

    private var connectedEmptyCard: some View {
        IdleYushouStageCard(
            title: "监听已就绪 · 静待 AI 开始工作",
            subtitle: "在任意项目运行 AI 编程工具后，进度与改动会实时出现在这里",
            isVisible: store.isExpanded,
            onCollapse: shouldRenderHeaderBar ? nil : onCollapse
        )
    }

    private var disconnectedCard: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .center, spacing: 7) {
                Image(systemName: "bolt.horizontal.circle")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(PulsePalette.warn)
                Text("后台监听服务未启动")
                    .font(NotchTypography.compactTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                Spacer(minLength: 0)
                if !shouldRenderHeaderBar {
                    HeaderCollapseIconButton(systemName: "chevron.up", help: "收起", action: onCollapse)
                }
            }

            Text("点击下方按钮即可自动启动本地后台监听服务。")
                .font(NotchTypography.rowSecondaryRegular)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.secondaryText)
                .fixedSize(horizontal: false, vertical: true)

            HStack(alignment: .center, spacing: 8) {
                Button {
                    store.startLocalDaemon()
                } label: {
                    HStack(alignment: .center, spacing: 4) {
                        Image(systemName: store.isDaemonActionInFlight ? "hourglass" : "play.fill")
                            .font(.system(size: 9, weight: .semibold))
                        Text(store.isDaemonActionInFlight ? "正在启动…" : "启动后台监听")
                            .font(NotchTypography.rowSecondaryStrong)
                            .lineLimit(1)
                    }
                    .foregroundStyle(PulsePalette.darkButtonLabel)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.white.opacity(store.isDaemonActionInFlight ? 0.55 : 0.92))
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .fixedSize()
                }
                .buttonStyle(.plain)
                .disabled(store.isDaemonActionInFlight)

                Button {
                    store.refreshSnapshot()
                } label: {
                    HStack(alignment: .center, spacing: 4) {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 9, weight: .semibold))
                        Text("重新连接")
                            .font(NotchTypography.rowSecondaryStrong)
                            .lineLimit(1)
                    }
                    .foregroundStyle(PulsePalette.primaryText)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(PulsePalette.cardFillStrong)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .fixedSize()
                }
                .buttonStyle(.plain)

                if store.daemonProbe.canManageLocally && !store.daemonProbe.launchAgentInstalled {
                    Button {
                        store.setLaunchAgentEnabled(true)
                    } label: {
                        Text("后台服务开机自启")
                            .font(NotchTypography.rowSecondary)
                            .lineLimit(1)
                            .foregroundStyle(PulsePalette.sky.opacity(store.isDaemonActionInFlight ? 0.45 : 0.90))
                            .padding(.horizontal, 4)
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
                            .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .disabled(store.isDaemonActionInFlight)
                }

                Spacer(minLength: 0)
            }

            if let notice = store.lastDaemonActionNotice?.trimmingCharacters(in: .whitespacesAndNewlines),
               !notice.isEmpty {
                Text(notice)
                    .font(NotchTypography.rowSecondaryRegular)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.warn)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(alignment: .leading, spacing: 6) {
                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        showManualDaemonCommand.toggle()
                    }
                } label: {
                    HStack(alignment: .center, spacing: 4) {
                        Image(systemName: showManualDaemonCommand ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text("手动命令")
                            .font(NotchTypography.rowSecondary)
                    }
                    .foregroundStyle(PulsePalette.metaText)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if showManualDaemonCommand {
                    HStack(alignment: .center, spacing: 6) {
                        Text(Self.drawerCommand)
                            .font(NotchTypography.rowSecondaryMono)
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 4)
                        Button {
                            store.copyToClipboard(Self.drawerCommand, toast: "启动命令已复制 ✓")
                        } label: {
                            HStack(alignment: .center, spacing: 3) {
                                Image(systemName: "doc.on.doc")
                                    .font(.system(size: 9, weight: .semibold))
                                Text("复制")
                                    .font(NotchTypography.microBadge)
                            }
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 2)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.16))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Color.black.opacity(0.35))
                    )

                    HStack(alignment: .center, spacing: 5) {
                        Image(systemName: "network")
                            .font(.system(size: 9, weight: .semibold))
                        Text(store.socketPath)
                            .font(NotchTypography.rowSecondaryMono)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(PulsePalette.metaText)
                }
            }

            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(drawerCardBackground(radius: 12))
        .onAppear {
            store.refreshDaemonLifecycle()
        }
    }

    @ViewBuilder
    private var toastLayer: some View {
        VStack(spacing: 6) {
            if store.isExpanded, let deniedDraft = store.pendingDeniedRuleDraft {
                HStack(spacing: 8) {
                    Text("已拒绝")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)

                    Button {
                        store.pendingDeniedRuleDraft = nil
                        store.openPolicyRuleDraftInSettings(deniedDraft)
                    } label: {
                        Text("固化为规则")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.16))
                            )
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()

                    Button {
                        store.pendingDeniedRuleDraft = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(PulsePalette.metaText)
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    Capsule(style: .continuous)
                        .fill(PulsePalette.elevatedSurface.opacity(0.96))
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(PulsePalette.sky.opacity(0.32), lineWidth: 1)
                )
                .shadow(color: Color.black.opacity(0.50), radius: 8, x: 0, y: 3)
                .transition(.opacity)
            }

            if store.isExpanded, let message = store.toastMessage, !message.isEmpty {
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
                    .transition(.opacity)
                    .allowsHitTesting(false)
            }
        }
        .padding(.bottom, 34)
    }
}

// MARK: - 外部任务需求概览条

enum ExternalTaskNodeLiveStatus: Equatable {
    case running(hasRedAlert: Bool, hasWaitingUser: Bool, hasWatchAlert: Bool = false)
    case localDone
    case completed
    case pending
}

enum ExternalTaskWaveMatcher {
    static func externalTaskContext(_ ctx: ExternalTaskContext?, matches node: ExternalTaskNode) -> Bool {
        guard let ctx else { return false }
        let nodeId = node.id.trimmingCharacters(in: .whitespacesAndNewlines)
        let ctxId = ctx.issueId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !nodeId.isEmpty, !ctxId.isEmpty, ctxId == nodeId {
            return true
        }
        let nodeIdent = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        let ctxIdent = (ctx.identifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !nodeIdent.isEmpty, !ctxIdent.isEmpty, ctxIdent.caseInsensitiveCompare(nodeIdent) == .orderedSame {
            return true
        }
        return false
    }

    static func wave(_ wave: WorkWave, matches node: ExternalTaskNode) -> Bool {
        if let waveTask = wave.externalTask {
            return externalTaskContext(waveTask, matches: node)
        }
        return wave.workers.contains { externalTaskContext($0.externalTask, matches: node) }
    }

    static func status(for node: ExternalTaskNode, in waves: [WorkWave]) -> ExternalTaskNodeLiveStatus {
        let matchedWaves = waves.filter { wave($0, matches: node) }
        let runningWaves = matchedWaves.filter(\.isRunning)
        if !runningWaves.isEmpty {
            let hasRedAlert = runningWaves.contains { $0.hasVisibleRedAlert() }
            let hasWaitingUser = runningWaves.contains(where: \.hasWaitingUser)
            let hasWatchAlert = !hasRedAlert
                && !hasWaitingUser
                && runningWaves.contains(where: \.hasVisibleAmberAlert)
            return .running(
                hasRedAlert: hasRedAlert,
                hasWaitingUser: hasWaitingUser,
                hasWatchAlert: hasWatchAlert
            )
        }
        if node.isCompleted {
            return .completed
        }
        if !matchedWaves.isEmpty {
            return .localDone
        }
        return .pending
    }
}

struct ExternalTaskRequirementStrip: View {
    let req: ExternalTaskContext
    let waves: [WorkWave]
    let visibleTree: [ExternalTaskNode]
    let displayedWave: WorkWave?
    @Binding var selectedIssueId: String?
    var onSelectAll: (() -> Void)? = nil
    let onOpenURL: (String) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hoveredTabId: String? = nil
    @State private var isBoardLinkHovered: Bool = false

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private var rootIdentifier: String? {
        Self.nonEmpty(req.rootIdentifier) ?? Self.nonEmpty(req.identifier)
    }

    private var rootTitle: String {
        if let title = Self.nonEmpty(req.rootTitle) ?? Self.nonEmpty(req.title) {
            return title
        }
        let providerName = req.displayProviderName
        return providerName == "外部任务" ? "外部任务协作" : "\(providerName) 协作任务"
    }

    private var boardURL: String? {
        Self.nonEmpty(req.rootIssueUrl) ?? Self.nonEmpty(req.issueUrl)
    }

    /// 右上角唯一跳转链接：聚焦具体子单时直达该子单，处于并行概览或无子单链接时打开父看板。
    static func resolvedTopRightURL(
        req: ExternalTaskContext,
        activeNode: ExternalTaskNode?,
        displayedWave: WorkWave?
    ) -> String? {
        if let activeNode {
            if let displayedWave,
               ExternalTaskWaveMatcher.wave(displayedWave, matches: activeNode),
               let directUrl = Self.nonEmpty(displayedWave.externalTask?.issueUrl) {
                return directUrl
            }
            let nodeId = activeNode.id.trimmingCharacters(in: .whitespacesAndNewlines)
            if let rootUrl = Self.nonEmpty(req.rootIssueUrl),
               !nodeId.isEmpty,
               nodeId != Self.nonEmpty(req.rootIssueId),
               let parsed = URL(string: rootUrl),
               !parsed.lastPathComponent.isEmpty,
               parsed.lastPathComponent != "/" {
                return parsed.deletingLastPathComponent().appendingPathComponent(nodeId).absoluteString
            }
        }
        return Self.nonEmpty(req.rootIssueUrl) ?? Self.nonEmpty(req.issueUrl)
    }

    /// 清理子单短标题：去掉冗余的「执行：/处理：/研发：/修复：/需求：/前端：/后端：」前缀及括号内的长仓库名，避免切页标签在关键位置被截断。
    static func compactNodeTitle(_ rawTitle: String) -> String {
        compactNodeTitle(rawTitle, parentTitle: nil)
    }

    /// 清理子单短标题并支持剥离与父任务共享的公共前缀，优先保留有区分度的子单后缀。
    static func compactNodeTitle(_ rawTitle: String, parentTitle: String?) -> String {
        func normalizeTitle(_ raw: String) -> String {
            var value = singleLinePrompt(raw)
            let prefixes = [
                "执行：", "执行:", "处理：", "处理:",
                "研发：", "研发:", "修复：", "修复:",
                "需求：", "需求:", "前端：", "前端:",
                "后端：", "后端:",
            ]
            for prefix in prefixes where value.hasPrefix(prefix) {
                value = String(value.dropFirst(prefix.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
            if let parenIdx = value.firstIndex(where: { $0 == "(" || $0 == "（" }) {
                let head = value[..<parenIdx].trimmingCharacters(in: .whitespacesAndNewlines)
                if !head.isEmpty {
                    value = head
                }
            }
            return value
        }

        var text = normalizeTitle(rawTitle)

        if let parentTitle {
            let parent = normalizeTitle(parentTitle)
            if !parent.isEmpty && !text.isEmpty && text != parent {
                let separators = CharacterSet(charactersIn: "｜|-–—：:/· ")
                if text.hasPrefix(parent) {
                    let tail = text.dropFirst(parent.count)
                    if let firstScalar = tail.unicodeScalars.first, separators.contains(firstScalar) {
                        let remainder = String(tail).trimmingCharacters(in: separators)
                        if remainder.count >= 2 {
                            text = remainder
                        }
                    }
                } else {
                    let commonPrefix = text.commonPrefix(with: parent)
                    if commonPrefix.count >= 4 {
                        let tail = text.dropFirst(commonPrefix.count)
                        let boundaryAtPrefixEnd = commonPrefix.unicodeScalars.last.map { separators.contains($0) } ?? false
                        let boundaryAtTailStart = tail.unicodeScalars.first.map { separators.contains($0) } ?? false
                        if boundaryAtPrefixEnd || boundaryAtTailStart {
                            let remainder = String(tail).trimmingCharacters(in: separators)
                            if remainder.count >= 2 {
                                text = remainder
                            }
                        }
                    }
                }
            }
        }

        if text.count > 14 {
            return String(text.prefix(14)) + "…"
        }
        return text
    }

    /// 诚实的子单进度摘要：明确区分「已关单」与「本机跑完待验收」，杜绝双打钩却显示 0/2 完成的矛盾。
    static func progressSummaryText(visibleTree: [ExternalTaskNode], waves: [WorkWave]) -> String {
        let total = visibleTree.count
        guard total > 1 else { return "" }
        var runningCount = 0
        var closedCount = 0
        var localDoneCount = 0
        for node in visibleTree {
            switch ExternalTaskWaveMatcher.status(for: node, in: waves) {
            case .running:
                runningCount += 1
            case .completed:
                closedCount += 1
            case .localDone:
                localDoneCount += 1
            case .pending:
                break
            }
        }
        if runningCount > 0 {
            return closedCount > 0
                ? "\(runningCount) 运行中 · \(closedCount)/\(total) 已关单"
                : "\(runningCount) 运行中 · \(total) 子单"
        }
        if closedCount > 0 {
            return "\(closedCount)/\(total) 已关单"
        }
        if localDoneCount > 0 {
            return "\(localDoneCount)/\(total) 待验收"
        }
        return "\(total) 子单"
    }

    struct SubIssueTabVisualStyle: Equatable {
        let idColor: Color
        let titleColor: Color
        let separatorColor: Color
        let fillColor: Color
        let borderColor: Color
        let titleUsesStrongWeight: Bool
        let usesSelectedContainer: Bool
    }

    /// 统一计算「全部 / 子单」二级切换条的视觉层级，与顶栏 `HeaderTabChip` / `StageSpotlightCanvas` 保持 1:1 同源材质：
    /// - 选中态：纯平哑光无边框胶囊（`PulsePalette.matteTabActive` + 纯白文字）；
    /// - 悬停态：极轻雾面无边框胶囊（`white 0.05` + `#CFD4DE`）；
    /// - 未选中静息态：透明无框 + 编号与标题统一退后到 `metaText`（`isRunning` 仅驱动左侧圆点颜色，绝不把标题提亮到纯白）。
    static func tabVisualStyle(isSelected: Bool, isHovered: Bool) -> SubIssueTabVisualStyle {
        if isSelected {
            return SubIssueTabVisualStyle(
                idColor: PulsePalette.primaryText,
                titleColor: PulsePalette.primaryText,
                separatorColor: PulsePalette.secondaryText,
                fillColor: PulsePalette.matteTabActive,
                borderColor: Color.clear,
                titleUsesStrongWeight: true,
                usesSelectedContainer: true
            )
        }
        if isHovered {
            return SubIssueTabVisualStyle(
                idColor: Color(agentPulseHex: 0xCFD4DE),
                titleColor: Color(agentPulseHex: 0xCFD4DE),
                separatorColor: PulsePalette.tertiaryText,
                fillColor: Color.white.opacity(0.05),
                borderColor: Color.clear,
                titleUsesStrongWeight: false,
                usesSelectedContainer: false
            )
        }
        return SubIssueTabVisualStyle(
            idColor: PulsePalette.metaText,
            titleColor: PulsePalette.metaText,
            separatorColor: PulsePalette.tertiaryText,
            fillColor: Color.clear,
            borderColor: Color.clear,
            titleUsesStrongWeight: false,
            usesSelectedContainer: false
        )
    }

    var body: some View {
        let subIssueTabs = Self.subIssueNodes(from: visibleTree, req: req)
        let activeNode: ExternalTaskNode? = selectedIssueId.flatMap { id in
            subIssueTabs.first(where: { $0.id == id })
        }
        let runningSubIssueCount = visibleTree.filter {
            if case .running = ExternalTaskWaveMatcher.status(for: $0, in: waves) {
                return true
            }
            return false
        }.count

        if Self.shouldShowSubIssueStrip(visibleTree: visibleTree, req: req) {
            // 无外框统一分段 Tab 底座：首项常驻「全部」，其后仅列子单（不再重复展示顶栏已有的父任务节点）
            HStack(alignment: .center, spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        allOverviewTab(runningCount: runningSubIssueCount, isSelected: activeNode == nil)
                        ForEach(subIssueTabs, id: \.id) { node in
                            let isHighlighted = activeNode?.id == node.id
                            issueNodeTab(node, isSelected: isHighlighted)
                        }
                    }
                }

                let topRightURL = Self.resolvedTopRightURL(
                    req: req,
                    activeNode: activeNode,
                    displayedWave: displayedWave
                )
                if let topRightURL {
                    Button {
                        onOpenURL(topRightURL)
                    } label: {
                        HStack(spacing: 3) {
                            Text("看板")
                                .font(NotchTypography.rowSecondary)
                            Image(systemName: "arrow.up.forward")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        .foregroundStyle(isBoardLinkHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                        .padding(.horizontal, 6)
                        .frame(height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(isBoardLinkHovered ? Color.white.opacity(0.08) : Color.clear)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .onHover { hovering in
                        withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                            isBoardLinkHovered = hovering
                        }
                    }
                    .fixedSize()
                    .help("在浏览器打开 \(activeNode?.identifier ?? rootIdentifier ?? req.displayProviderName)")
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 28, alignment: .leading)
            .onDisappear {
                hoveredTabId = nil
            }
        } else if displayedWave?.externalTask == nil {
            // 无聚焦子任务卡时的兜底一行无框需求抬头（有聚焦卡时标题与链接已整合进主卡头部，不再重复占高）
            HStack(alignment: .center, spacing: 8) {
                if let rootIdentifier {
                    Text(rootIdentifier)
                        .font(NotchTypography.rowSecondaryMono)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.secondaryText)
                        .fixedSize()
                }
                Text(rootTitle)
                    .font(NotchTypography.rowPrimary)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 8)
                if let boardURL {
                    Button {
                        onOpenURL(boardURL)
                    } label: {
                        HStack(spacing: 3) {
                            Text("看板")
                                .font(NotchTypography.rowSecondary)
                            Image(systemName: "arrow.up.forward")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        .foregroundStyle(isBoardLinkHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .onHover { hovering in
                        withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                            isBoardLinkHovered = hovering
                        }
                    }
                    .fixedSize()
                    .help("在浏览器打开 \(rootIdentifier ?? req.displayProviderName) 需求看板")
                }
            }
            .padding(.horizontal, 14)
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 24, alignment: .leading)
        }
    }

    private func allOverviewTab(runningCount: Int, isSelected: Bool) -> some View {
        let tabId = "__all__"
        let isHovered = hoveredTabId == tabId
        let style = Self.tabVisualStyle(isSelected: isSelected, isHovered: isHovered)
        let tooltip: String = {
            if runningCount >= 2 {
                return "切换为全部视图，同时查看 \(runningCount) 个运行中的子任务"
            }
            return "切换为全部视图，查看父需求总览与最新焦点任务"
        }()
        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                selectedIssueId = nil
                onSelectAll?()
            }
        } label: {
            HStack(spacing: 4) {
                Text("全部")
                    .font(style.titleUsesStrongWeight ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary)
                    .foregroundStyle(style.titleColor)
                    .lineLimit(1)
                if runningCount >= 2 {
                    Text("\(runningCount)")
                        .font(NotchTypography.rowSecondaryMono)
                        .monospacedDigit()
                        .foregroundStyle(isSelected ? PulsePalette.bodyText : PulsePalette.metaText)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 9)
            .frame(height: 25)
            .background(
                Capsule(style: .continuous)
                    .fill(style.fillColor)
            )
            .contentShape(Capsule(style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                hoveredTabId = hovering ? tabId : (hoveredTabId == tabId ? nil : hoveredTabId)
            }
        }
        .help(tooltip)
    }

    /// 判断节点是否就是顶栏工作区 Tab 已经展示的根父需求本身（用于从二级切换条中剔除重复的父单胶囊）。
    static func isRootParentNode(_ node: ExternalTaskNode, req: ExternalTaskContext) -> Bool {
        if nonEmpty(node.parentIssueId) != nil {
            return false
        }
        let trimmedId = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        if let rootId = nonEmpty(req.rootIssueId) {
            if node.id == rootId {
                return true
            }
            if !trimmedId.isEmpty,
               let rootIdent = nonEmpty(req.rootIdentifier),
               trimmedId.caseInsensitiveCompare(rootIdent) == .orderedSame {
                return true
            }
            return false
        }
        if !trimmedId.isEmpty,
           let rootIdent = nonEmpty(req.rootIdentifier) ?? nonEmpty(req.identifier) {
            return trimmedId.caseInsensitiveCompare(rootIdent) == .orderedSame
        }
        return node.depth == 0
    }

    /// 二级切换条中的子单列表：剔除与顶栏重复的根父需求节点，仅保留具体子任务。
    static func subIssueNodes(
        from visibleTree: [ExternalTaskNode],
        req: ExternalTaskContext
    ) -> [ExternalTaskNode] {
        visibleTree.filter { !isRootParentNode($0, req: req) }
    }

    /// 仅当存在至少 1 个可见子单且整体可见节点超过 1 个时展示「全部 + 子单」二级切换条。
    static func shouldShowSubIssueStrip(
        visibleTree: [ExternalTaskNode],
        req: ExternalTaskContext
    ) -> Bool {
        visibleTree.count > 1 && !subIssueNodes(from: visibleTree, req: req).isEmpty
    }

    private func issueNodeTab(_ node: ExternalTaskNode, isSelected: Bool) -> some View {
        let liveStatus = ExternalTaskWaveMatcher.status(for: node, in: waves)
        let shortTitle = Self.compactNodeTitle(
            node.title,
            parentTitle: Self.nonEmpty(req.rootTitle) ?? Self.nonEmpty(req.title)
        )
        let trimmedId = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        let fullNodeLabel = Self.formattedNodeLabel(node)
        let nodeLabel = fullNodeLabel.isEmpty ? trimmedId : fullNodeLabel
        let isHovered = hoveredTabId == node.id
        let style = Self.tabVisualStyle(isSelected: isSelected, isHovered: isHovered)
        let statusTooltip: String = {
            switch liveStatus {
            case .running(let hasRedAlert, let hasWaitingUser, let hasWatchAlert):
                if hasRedAlert {
                    return "\(nodeLabel) · 有告警需处理"
                }
                if hasWaitingUser {
                    return "\(nodeLabel) · 等待你的确认"
                }
                if hasWatchAlert {
                    return "\(nodeLabel) · 有运行提示"
                }
                return "\(nodeLabel) · 本机运行中"
            case .localDone:
                return "\(nodeLabel) · 本机已跑完（待验收 / 未关单）"
            case .completed:
                return "\(nodeLabel) · 已关单"
            case .pending:
                if node.status?.lowercased() == "in_review" {
                    return "\(nodeLabel) · 待验收（本机近期无会话）"
                }
                return node.isInProgress
                    ? "\(nodeLabel) · 进行中（本机近期无会话）"
                    : "\(nodeLabel) · 本机未执行"
            }
        }()

        let hasLeadingIndicator = Self.showsLeadingIndicator(for: liveStatus)

        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                selectedIssueId = (selectedIssueId == node.id) ? nil : node.id
            }
        } label: {
            HStack(spacing: 6) {
                if hasLeadingIndicator {
                    issueNodeStatusIndicator(liveStatus)
                }

                if !trimmedId.isEmpty {
                    Text(trimmedId)
                        .font(style.titleUsesStrongWeight ? NotchTypography.rowSecondaryMonoStrong : NotchTypography.rowSecondaryMono)
                        .monospacedDigit()
                        .foregroundStyle(style.idColor)
                        .lineLimit(1)
                }

                if !shortTitle.isEmpty {
                    if !trimmedId.isEmpty {
                        Text("·")
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(style.separatorColor)
                    }
                    Text(shortTitle)
                        .font(style.titleUsesStrongWeight ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary)
                        .foregroundStyle(style.titleColor)
                        .lineLimit(1)
                }
            }
            .padding(.leading, hasLeadingIndicator ? 6 : 9)
            .padding(.trailing, 9)
            .frame(height: 25)
            .background(
                Capsule(style: .continuous)
                    .fill(style.fillColor)
            )
            .contentShape(Capsule(style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                hoveredTabId = hovering ? node.id : (hoveredTabId == node.id ? nil : hoveredTabId)
            }
        }
        .help(statusTooltip)
    }

    static func showsLeadingIndicator(for status: ExternalTaskNodeLiveStatus) -> Bool {
        switch status {
        case .running, .completed:
            return true
        case .localDone, .pending:
            return false
        }
    }

    static func runningIndicatorColor(
        hasRedAlert: Bool,
        hasWaitingUser: Bool,
        hasWatchAlert: Bool
    ) -> Color {
        if hasRedAlert { return PulsePalette.coral }
        if hasWaitingUser { return PulsePalette.amber }
        if hasWatchAlert { return PulsePalette.warn }
        return PulsePalette.emerald
    }

    @ViewBuilder
    private func issueNodeStatusIndicator(_ status: ExternalTaskNodeLiveStatus) -> some View {
        switch status {
        case .running(let hasRedAlert, let hasWaitingUser, let hasWatchAlert):
            let dotColor = Self.runningIndicatorColor(
                hasRedAlert: hasRedAlert,
                hasWaitingUser: hasWaitingUser,
                hasWatchAlert: hasWatchAlert
            )
            Circle()
                .fill(dotColor)
                .frame(width: 5, height: 5)
        case .completed:
            Image(systemName: "checkmark")
                .font(.system(size: 8.5, weight: .bold))
                .foregroundStyle(PulsePalette.emerald.opacity(0.85))
        case .localDone, .pending:
            EmptyView()
        }
    }

    static func formattedNodeLabel(_ node: ExternalTaskNode) -> String {
        let shortTitle = compactNodeTitle(node.title)
        let trimmedId = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        if shortTitle.isEmpty { return trimmedId }
        if trimmedId.isEmpty { return shortTitle }
        return "\(trimmedId) · \(shortTitle)"
    }
}

/// 归属本人的已聚合外部子单（如 `in_review` / `in_progress`），当本机近期无活跃会话缓存时展示的轻量卡片，
/// 支持直接发评论唤醒子单 Agent 或跳转看板。
struct ExternalTaskRemoteNodeCard: View {
    let store: PulseStore
    let workspace: WorkspaceSummary
    let req: ExternalTaskContext
    let node: ExternalTaskNode
    var showCompactContextHeader: Bool = false
    let onOpenURL: (String) -> Void

    static func compactContextHeaderText(for node: ExternalTaskNode) -> String? {
        let label = ExternalTaskRequirementStrip.formattedNodeLabel(node)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return label.isEmpty ? nil : label
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var commentDraft: String = ""
    @FocusState private var isCommentFocused: Bool

    private var statusBadge: (label: String, tint: Color, isCheckmark: Bool) {
        let lower = node.status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        switch lower {
        case "in_review":
            return ("待验收", PulsePalette.emerald, true)
        case "in_progress", "running":
            return ("进行中", PulsePalette.amber, false)
        default:
            return (node.isCompleted ? "已完成" : "待处理", PulsePalette.secondaryText, node.isCompleted)
        }
    }

    private var resolvedIssueURL: String? {
        ExternalTaskRequirementStrip.resolvedTopRightURL(
            req: req,
            activeNode: node,
            displayedWave: nil
        )
    }

    private var resolvedProvider: String {
        let raw = req.provider?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? "multica" : raw
    }

    private var resolvedAgentType: String {
        if let agent = workspace.agentTypes
            .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty }) {
            return agent
        }
        if let agent = workspace.waves.first?.agentTypes
            .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty }) {
            return agent
        }
        return "pi"
    }

    var body: some View {
        let badge = statusBadge
        let trimmedComment = commentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let mascotMetrics = WaveCard.headerMascotMetrics(hasSecondaryHeaderContent: true)
        let compactContextLine = showCompactContextHeader
            ? Self.compactContextHeaderText(for: node)
            : nil

        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 8) {
                if let compactContextLine {
                    Text(compactContextLine)
                        .font(NotchTypography.tileLabel)
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                HStack(alignment: .center, spacing: 8) {
                    InteractiveMascotFocusButton(
                        agentType: resolvedAgentType,
                        isProcessing: false,
                        isVisible: store.isExpanded,
                        metrics: mascotMetrics,
                        isExternalTask: true,
                        onFocusHost: {
                            if let url = resolvedIssueURL {
                                onOpenURL(url)
                            }
                        }
                    )

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .center, spacing: 6) {
                            if badge.isCheckmark {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(badge.tint)
                            } else {
                                Circle()
                                    .fill(badge.tint)
                                    .frame(width: 6, height: 6)
                            }

                            Text(badge.label)
                                .font(NotchTypography.statusInline)
                                .foregroundStyle(badge.tint)
                                .lineLimit(1)
                        }

                        Text("本机近期暂无该子单执行记录，可直接发评论追问或唤醒")
                            .font(NotchTypography.rowPrimaryRegular)
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                }
            }

            HStack(spacing: 6) {
                Text("评论")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)
                    .padding(.horizontal, 8)
                    .frame(height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Color.white.opacity(0.07))
                    )
                    .fixedSize()

                TextField(
                    "",
                    text: $commentDraft,
                    prompt: Text("写评论追问或唤醒该子单…")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundColor(PulsePalette.metaText)
                )
                .labelsHidden()
                .accessibilityLabel("写评论追问或唤醒该子单…")
                .textFieldStyle(.plain)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .focused($isCommentFocused)
                .onSubmit {
                    submitComment()
                }
                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)

                if !trimmedComment.isEmpty {
                    Button {
                        submitComment()
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(PulsePalette.sky)
                            .frame(width: 24, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .accessibilityLabel("发送评论")
                    .transition(.opacity)
                }
            }
            .padding(.horizontal, 5)
            .frame(minHeight: 34)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(PulsePalette.matteTile)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.75)
            )
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Color.clear)
        .onChange(of: isCommentFocused) { _, focused in
            store.setInlineInputActive(id: "remote-node-\(node.id)", active: focused)
        }
        .onDisappear {
            store.setInlineInputActive(id: "remote-node-\(node.id)", active: false)
        }
    }

    private func submitComment() {
        let content = commentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty else { return }
        let targetId = node.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !targetId.isEmpty else { return }
        let savedDraft = content
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            commentDraft = ""
            isCommentFocused = false
        }
        store.setInlineInputActive(id: "remote-node-\(node.id)", active: false)

        store.postOrchestratorComment(
            provider: resolvedProvider,
            issueId: targetId,
            cwd: workspace.cwd,
            content: content,
            attachments: [],
            onResult: { ok in
                guard !ok else { return }
                if commentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    commentDraft = savedDraft
                }
                store.showToast("评论发送失败，草稿已保留")
            }
        )
        store.showToast("已发送评论至 \(node.identifier.isEmpty ? "子单" : node.identifier) ✓")
    }
}

/// 独立隔离的纵向滚动容器：
/// 1. macOS 15+ 使用原生 `.onScrollGeometryChange(for: DrawerVerticalScrollEdgeState.self)`，
///    仅在「到达/离开顶部或底部」的布尔值翻转时更新状态，滚动过程中零 SwiftUI 重绘，保持原生 120Hz 丝滑度；
/// 2. 直接用 `contentSize - containerSize - contentOffset` 计算剩余距离，滚到底部立即隐藏渐隐与「下滑查看更多」提示。
private struct DrawerVerticalScrollContainer<Content: View>: View {
    let store: PulseStore
    let drawerWidth: CGFloat
    let hideBottomPill: Bool
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var edgeState = DrawerVerticalScrollEdgeState()
    @State private var fallbackViewportHeight: CGFloat = 0

    var body: some View {
        scrollView
            .frame(width: drawerWidth)
            .overlay(alignment: .top) { topFade }
            .overlay(alignment: .bottom) {
                DrawerBottomFadeOverlay(
                    store: store,
                    hideBottomPill: hideBottomPill,
                    canScrollDown: edgeState.canScrollDown,
                    reduceMotion: reduceMotion
                )
            }
    }

    @ViewBuilder
    private var scrollView: some View {
        if #available(macOS 15.0, *) {
            ScrollView(.vertical, showsIndicators: false) {
                content()
            }
            .onScrollGeometryChange(for: DrawerVerticalScrollEdgeState.self) { geo in
                guard geo.containerSize.height > 24 else {
                    return DrawerVerticalScrollEdgeState()
                }
                let offsetY = geo.contentOffset.y + geo.contentInsets.top
                let maxOffset = max(0, geo.contentSize.height - geo.containerSize.height)
                return DrawerVerticalScrollEdgeState(
                    canScrollUp: offsetY > 6,
                    canScrollDown: maxOffset > 12 && (maxOffset - offsetY) > 12
                )
            } action: { _, next in
                guard edgeState != next else { return }
                edgeState = next
            }
        } else {
            ScrollView(.vertical, showsIndicators: false) {
                content()
                    .background(
                        GeometryReader { proxy in
                            let frame = proxy.frame(in: .named("drawerVerticalScrollFallback"))
                            Color.clear.preference(
                                key: DrawerScrollBoundsKey.self,
                                value: DrawerScrollBounds(minY: frame.minY, maxY: frame.maxY)
                            )
                        }
                    )
            }
            .coordinateSpace(name: "drawerVerticalScrollFallback")
            .background(
                GeometryReader { proxy in
                    Color.clear.preference(
                        key: DrawerScrollViewportHeightKey.self,
                        value: proxy.size.height
                    )
                }
            )
            .onPreferenceChange(DrawerScrollViewportHeightKey.self) { height in
                guard height > 0, abs(height - fallbackViewportHeight) >= 0.5 else { return }
                fallbackViewportHeight = height
            }
            .onPreferenceChange(DrawerScrollBoundsKey.self) { bounds in
                guard fallbackViewportHeight > 24 else { return }
                let next = DrawerVerticalScrollEdgeState(
                    canScrollUp: bounds.minY < -6,
                    canScrollDown: (bounds.maxY - fallbackViewportHeight) > 12
                )
                guard edgeState != next else { return }
                edgeState = next
            }
        }
    }

    private var topFade: some View {
        LinearGradient(
            colors: [
                PulsePalette.island.opacity(0.92),
                PulsePalette.island.opacity(0.42),
                PulsePalette.island.opacity(0)
            ],
            startPoint: .top,
            endPoint: .bottom
        )
        .frame(height: 18)
        .opacity(edgeState.canScrollUp ? 1 : 0)
        .animation(reduceMotion ? nil : NotchMotion.hover, value: edgeState.canScrollUp)
        .allowsHitTesting(false)
    }
}

/// 底部渐隐提示叶子视图：仅在确实可向下滚动时才订阅 `store.desiredExpandedHeight`，
/// 避免抽屉高度回写时二次失效 `ExpandedDrawerView` 与整棵 `WaveCard` 子树。
private struct DrawerBottomFadeOverlay: View {
    let store: PulseStore
    let hideBottomPill: Bool
    let canScrollDown: Bool
    let reduceMotion: Bool

    var body: some View {
        let showBottomCue = canScrollDown
            && store.desiredExpandedHeight >= NotchGeometry.maxExpandedHeight - 2
        ZStack(alignment: .bottom) {
            LinearGradient(
                stops: [
                    .init(color: PulsePalette.island.opacity(0), location: 0),
                    .init(color: PulsePalette.island.opacity(0.45), location: 0.35),
                    .init(color: PulsePalette.island.opacity(0.86), location: 0.72),
                    .init(color: PulsePalette.island.opacity(0.98), location: 1.0)
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: 44)

            if !hideBottomPill {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.compact.down")
                        .font(.system(size: 10, weight: .semibold))
                    Text("下滑查看更多")
                        .font(NotchTypography.rowSecondary)
                }
                .foregroundStyle(Color.white.opacity(0.68))
                .padding(.horizontal, 9)
                .padding(.vertical, 3)
                .background(
                    Capsule(style: .continuous)
                        .fill(PulsePalette.island.opacity(0.88))
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(Color.white.opacity(0.11), lineWidth: 0.75)
                )
                .padding(.bottom, 7)
            }
        }
        .opacity(showBottomCue ? 1 : 0)
        .animation(reduceMotion ? nil : NotchMotion.hover, value: showBottomCue)
        .allowsHitTesting(false)
    }
}

// ============================================================================
// IdleYushouStageCard — 空闲值守舞台（3 组光学眼眸错相值班 + 悬停同步视线跟随）
//
// 布局遵循 4pt/8pt 网格：
// - 横向 566pt 宽卡采用左舞台 + 右两行克制文案，整卡锁定紧凑高度（绝不侵占半屏）；
// - 3 组光学眼眸各自按 0Hz 空闲 + 错相 1.4s 定时 180ms 眨眼，纯 OLED 无边框悬浮。
// ============================================================================

struct IdleYushouStageCard: View {
    let title: String
    let subtitle: String
    let isVisible: Bool
    var onCollapse: (() -> Void)? = nil

    nonisolated static let candidateAgentTypes: [String] = [
        "antigravity",
        "claude-code",
        "codex",
        "pi",
        "workbuddy",
        "dsh",
        "copilot",
    ]

    nonisolated static let trioCount: Int = 3
    static let staggeredFrameOffsets: [Int] = [0, 3, 5]
    static let slotWidth: CGFloat = 56
    static let slotHeight: CGFloat = 36
    static let eyeWidth: CGFloat = 54
    static let eyeHeight: CGFloat = 34

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible
    @Environment(\.vigilOpticalEyeEngine) private var opticalEyeEngine
    @Environment(\.vigilOpticalEyeFallbackArchetype) private var fallbackArchetype
    @State private var selectedAgents: [String] = IdleYushouStageCard.pickRandomTrio()
    @State private var isStageHovered = false

    nonisolated static func shouldAnimate(
        isVisible: Bool,
        drawerVisible: Bool,
        reduceMotion: Bool
    ) -> Bool {
        isVisible && drawerVisible && !reduceMotion
    }

    nonisolated static func pickRandomTrio(excluding previous: [String] = []) -> [String] {
        let pool = candidateAgentTypes
        guard pool.count > trioCount else { return Array(pool.prefix(trioCount)) }
        let previousSet = Set(previous)
        for _ in 0..<8 {
            let candidate = Array(pool.shuffled().prefix(trioCount))
            if previousSet.isEmpty || Set(candidate) != previousSet {
                return candidate
            }
        }
        return Array(pool.shuffled().prefix(trioCount))
    }

    private var activeAgents: [String] {
        selectedAgents.count == Self.trioCount
            ? selectedAgents
            : Array(Self.candidateAgentTypes.prefix(Self.trioCount))
    }

    private var shouldRunAnimation: Bool {
        Self.shouldAnimate(
            isVisible: isVisible,
            drawerVisible: drawerVisible,
            reduceMotion: reduceMotion
        )
    }

    var body: some View {
        HStack(alignment: .center, spacing: 20) {
            Button {
                shuffleTrio()
            } label: {
                trioStage
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help("点击换三位 Agent 眼眸值班")
            .onHover { hovering in
                isStageHovered = hovering
                if hovering {
                    NSCursor.pointingHand.set()
                } else {
                    NSCursor.arrow.set()
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 6) {
                    Circle()
                        .fill(PulsePalette.emerald.opacity(0.86))
                        .frame(width: 6, height: 6)

                    Text(title)
                        .font(NotchTypography.statusInline)
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Text(subtitle)
                    .font(NotchTypography.metricMeta)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            if let onCollapse {
                HeaderCollapseIconButton(systemName: "chevron.up", help: "收起", action: onCollapse)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .clipped()
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(Color.clear)
        )
        .onChange(of: isVisible) { wasVisible, nowVisible in
            if !wasVisible && nowVisible {
                shuffleTrio()
            }
        }
        .onDisappear {
            if isStageHovered {
                isStageHovered = false
                NSCursor.arrow.set()
            }
        }
    }

    private var trioStage: some View {
        HStack(alignment: .center, spacing: 8) {
            ForEach(Array(activeAgents.enumerated()), id: \.offset) { idx, agentType in
                Color.clear
                    .frame(width: Self.slotWidth, height: Self.slotHeight)
                    .overlay(alignment: .center) {
                        OpticalEyesView(
                            specimen: OpticalEyeSpecimen.resolve(agentType: agentType, fallback: fallbackArchetype),
                            emotion: isStageHovered ? .happy : .idle,
                            engine: opticalEyeEngine,
                            width: Self.eyeWidth,
                            height: Self.eyeHeight,
                            isVisible: isVisible && drawerVisible,
                            blinkPhaseOffset: Double(idx) * 1.4
                        )
                    }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("三位光学眼眸空闲值守")
    }

    private func shuffleTrio() {
        selectedAgents = Self.pickRandomTrio(excluding: selectedAgents)
    }
}
