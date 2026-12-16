import SwiftUI
import Foundation

// ============================================================================
// ExpandedDrawerView — 展开态：项目工作台（宽 610 × 高度随内容自适应 240–540）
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

private struct VigilDrawerVisibleKey: EnvironmentKey {
    static let defaultValue: Bool = true
}

extension EnvironmentValues {
    var vigilDrawerVisible: Bool {
        get { self[VigilDrawerVisibleKey.self] }
        set { self[VigilDrawerVisibleKey.self] = newValue }
    }
}

struct ExpandedDrawerView: View {
    let store: PulseStore
    let metrics: NotchMetrics
    let onCollapse: () -> Void

    private static let drawerCommand = "npm run replay -- daemon --llm auto"
    /// 灵动岛高度有限：旧版会话视图只展示最近 4 轮，更早的收敛成一行提示。
    private static let maxVisibleTurns = 4

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var measuredContentHeight: CGFloat = 0
    @State private var measuredHeaderHeight: CGFloat = drawerHeaderHeightFallback
    @State private var heightReportTask: Task<Void, Never>?
    @State private var selectedMulticaIssueId: String? = nil
    @State private var lastAppliedFocusWorkspaceId: String? = nil
    @State private var showManualDaemonCommand: Bool = false
    @State private var frozenInteractionsForCollapse: [InteractionRequest] = []

    /// 展开态内容需要避开屏幕顶部的物理刘海（尽量贴紧刘海下缘，不留多余黑带）。
    private var topInset: CGFloat {
        metrics.hasNotch ? max(10, metrics.notchHeight + 2) : 12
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
        return .asymmetric(
            insertion: .opacity.combined(with: .scale(scale: 0.985, anchor: .top)),
            removal: .opacity
                .combined(with: .move(edge: .top))
                .combined(with: .scale(scale: 0.97, anchor: .top))
        )
    }

    // MARK: - Body

    var body: some View {
        let drawerWidth = metrics.expandedSize.width
        VStack(spacing: 0) {
            DrawerHeaderView(store: store, onCollapse: onCollapse)
                .frame(width: drawerWidth, alignment: .leading)
                .clipped()
                .background(sectionHeightReader(DrawerHeaderHeightKey.self))

            DrawerVerticalScrollContainer(
                drawerWidth: drawerWidth,
                hideBottomPill: store.isExpanded && store.toastMessage != nil
            ) {
                VStack(alignment: .leading, spacing: 10) {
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
                            },
                            onOpenSettingsTour: {
                                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                    store.dismissOnboardingGuide()
                                }
                                NotificationCenter.default.post(name: .vigilOpenSettingsTour, object: nil)
                            }
                        )
                        .transition(smoothTopInsertTransition)
                    }

                    // v0.9：交互请求永远置顶 —— 按当前项目隔离；跨项目待审批收敛为一行轻量切换条。
                    interactionsSection

                    if let workspace = store.selectedWorkspace {
                        // 干预告警不再独立成卡：它内嵌在焦点任务卡里（见 WaveCard.alertStrip）。
                        wavesSection(for: workspace)
                    } else if let session = store.selectedSession {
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
                // NotchShape 左右外耳各占 expandedEarWidth(10pt)，这里用 10+10=20pt 与底边 10pt 保持视觉三边等距，
                // 同时满足同心圆角：外框 22pt = 卡片 12pt + 10pt 内距。
                .padding(.horizontal, NotchShape.expandedEarWidth + 10)
                .padding(.top, 8)
                .padding(.bottom, 10)
                .frame(width: drawerWidth, alignment: .leading)
                .clipped()
                .animation(
                    (!reduceMotion && store.isExpanded && store.visualExpanded) ? NotchMotion.contentResize : nil,
                    value: interactionLayoutKey
                )
                .background(sectionHeightReader(DrawerScrollContentHeightKey.self))
            }
        }
        .padding(.top, topInset)
        .frame(width: drawerWidth, alignment: .top)
        .frame(maxHeight: .infinity, alignment: .top)
        .clipped()
        .environment(\.vigilDrawerVisible, store.isExpanded)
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
        .onAppear {
            if store.isExpanded {
                frozenInteractionsForCollapse = liveAliveInteractions
            }
            consumePendingMulticaIssueFocus()
            triggerOnboardingIfNeeded()
        }
        .onChange(of: store.isExpanded) { _, expanded in
            if expanded {
                frozenInteractionsForCollapse = liveAliveInteractions
                reportDesiredHeightImmediatelyIfAllowed()
            } else if !store.visualExpanded && !store.isAnimatingExpansion {
                frozenInteractionsForCollapse = []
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
            }
        }
        .onChange(of: store.selectedWorkspace?.waves.map(\.id) ?? []) { _, _ in
            triggerOnboardingIfNeeded()
        }
        .onChange(of: store.activeOnboardingStep) { _, _ in
            scheduleDesiredHeightReport()
        }
        .onChange(of: store.pendingMulticaIssueFocusId) { _, newValue in
            if newValue != nil {
                consumePendingMulticaIssueFocus()
            }
        }
        .onChange(of: store.selectedWorkspaceId) { _, newWorkspaceId in
            if store.pendingMulticaIssueFocusId != nil {
                consumePendingMulticaIssueFocus()
            } else if lastAppliedFocusWorkspaceId == newWorkspaceId {
                lastAppliedFocusWorkspaceId = nil
            } else {
                lastAppliedFocusWorkspaceId = nil
                selectedMulticaIssueId = nil
            }
        }
        .onChange(of: store.isAnimatingExpansion) { _, animating in
            if !animating {
                if !store.isExpanded && !store.visualExpanded {
                    frozenInteractionsForCollapse = []
                }
                scheduleDesiredHeightReport()
            }
        }
        .onPreferenceChange(DrawerHeaderHeightKey.self) { height in
            guard height > 0, abs(height - measuredHeaderHeight) >= 0.5 else { return }
            measuredHeaderHeight = height
            reportDesiredHeightImmediatelyIfAllowed()
        }
        .onPreferenceChange(DrawerScrollContentHeightKey.self) { height in
            guard abs(height - measuredContentHeight) >= 0.5 else { return }
            measuredContentHeight = height
            reportDesiredHeightImmediatelyIfAllowed()
        }
        .onDisappear {
            heightReportTask?.cancel()
            heightReportTask = nil
        }
    }

    private func consumePendingMulticaIssueFocus() {
        guard let focusIssueId = store.pendingMulticaIssueFocusId else { return }
        let trimmedFocus = focusIssueId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedFocus.isEmpty else {
            store.pendingMulticaIssueFocusId = nil
            return
        }
        if let workspace = store.selectedWorkspace,
           let tree = workspace.multicaRequirement?.issueTree {
            let focusedWaves = workspace.waves.filter { store.isWaveFocused($0, in: workspace) }
            if let matched = tree.first(where: {
                ($0.id == trimmedFocus || $0.identifier.caseInsensitiveCompare(trimmedFocus) == .orderedSame)
                    && store.isIssueNodeFocused($0, in: focusedWaves, workspace: workspace)
            }) {
                selectedMulticaIssueId = matched.id
            } else {
                selectedMulticaIssueId = nil
            }
        } else {
            selectedMulticaIssueId = nil
        }
        lastAppliedFocusWorkspaceId = store.selectedWorkspaceId
        store.pendingMulticaIssueFocusId = nil
    }

    private var hasVisibleFocusWaveCard: Bool {
        guard let workspace = store.selectedWorkspace else {
            return false
        }
        let focusedWaves = workspace.multicaRequirement != nil
            ? workspace.waves.filter { store.isWaveFocused($0, in: workspace) }
            : workspace.waves
        if let selectedId = selectedMulticaIssueId,
           let tree = workspace.multicaRequirement?.issueTree,
           let activeIssueNode = tree.first(where: { $0.id == selectedId }),
           store.isIssueNodeFocused(activeIssueNode, in: focusedWaves, workspace: workspace) {
            return focusedWaves.contains { MulticaIssueWaveMatcher.wave($0, matches: activeIssueNode) }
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
        let total: CGFloat = measuredContentHeight > 0
            ? topInset
                + measuredHeaderHeight
                + measuredContentHeight
            : 168

        let clamped = min(
            max(total, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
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
        var currentRequests: [InteractionRequest] = []
        var otherRequests: [InteractionRequest] = []
        for req in alive {
            if let owner = store.owningWorkspace(for: req) {
                if owner.id == selectedWorkspace.id {
                    currentRequests.append(req)
                } else {
                    otherRequests.append(req)
                }
            } else {
                // 找不到归属工作区的请求留在当前视图，避免遗漏任何审批。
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
                        .fill(PulsePalette.amber.opacity(0.16))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.26), lineWidth: 0.75)
                )
                .fixedSize()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PulsePalette.amber.opacity(0.10))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(PulsePalette.amber.opacity(0.28), lineWidth: 0.75)
            )
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .help("切换到待审批所在项目并立即处理")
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
                    candidate = Self.nonEmptyTrimmed(owner.multicaRequirement?.rootIdentifier)
                        ?? Self.nonEmptyTrimmed(owner.multicaRequirement?.identifier)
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
        if let matchedIssueId = matchingMulticaIssueId(for: request, in: targetWorkspace) {
            store.pendingMulticaIssueFocusId = matchedIssueId
        } else {
            selectedMulticaIssueId = nil
        }
        store.selectWorkspace(targetWorkspace.id)
    }

    private func matchingMulticaIssueId(
        for request: InteractionRequest,
        in workspace: WorkspaceSummary
    ) -> String? {
        guard let tree = workspace.multicaRequirement?.issueTree, !tree.isEmpty else {
            return nil
        }
        let sid = request.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sid.isEmpty, sid.lowercased() != "unknown" {
            for wave in workspace.waves {
                let matchesWave = wave.primarySessionId == sid
                    || wave.workers.contains(where: { $0.sessionId == sid })
                if matchesWave,
                   let issue = wave.multicaIssue,
                   let node = tree.first(where: {
                       $0.id == issue.issueId
                           || (!((issue.identifier ?? "").isEmpty)
                               && $0.identifier.caseInsensitiveCompare(issue.identifier ?? "") == .orderedSame)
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

    // MARK: - 当下焦点任务卡（灵动岛只聚焦实时或最新一轮）

    /// 任务区主结构：
    /// - 有在跑任务时并列展示所有 `runningWaves`；
    /// - 全部空闲时只展示最新刚刚结束的那 1 张焦点卡（历史回放留给未来桌面 GUI）。
    private func wavesSection(for workspace: WorkspaceSummary) -> some View {
        let issueTree = workspace.multicaRequirement?.issueTree ?? []
        let focusedWaves = workspace.multicaRequirement != nil
            ? workspace.waves.filter { store.isWaveFocused($0, in: workspace) }
            : workspace.waves
        let visibleTree = issueTree.filter { store.isIssueNodeFocused($0, in: focusedWaves, workspace: workspace) }
        let activeIssueNode: MulticaIssueNode? = selectedMulticaIssueId.flatMap { selectedId in
            visibleTree.first(where: { $0.id == selectedId })
        }
        let primaryWaves: [WorkWave]
        if let activeIssueNode {
            let matchedWaves = focusedWaves.filter { MulticaIssueWaveMatcher.wave($0, matches: activeIssueNode) }
            let matchedRunning = matchedWaves.filter(\.isRunning)
            // 同一子任务同一时间只展示最新 1 张焦点卡：有在跑只看最新运行中，全结束只看最新 1 轮。
            primaryWaves = matchedRunning.isEmpty
                ? Array(matchedWaves.prefix(1))
                : Array(matchedRunning.prefix(1))
        } else {
            let runningWaves = focusedWaves.filter(\.isRunning)
            if !runningWaves.isEmpty {
                if workspace.multicaRequirement != nil {
                    // Multica 需求聚合态：每个活跃子任务最多展示最新 1 张运行中卡片，避免同子单重复堆叠。
                    primaryWaves = distinctMulticaFocusWaves(in: runningWaves, limit: runningWaves.count)
                } else {
                    primaryWaves = runningWaves
                }
            } else {
                // 全部空闲时统一只展示最新 1 张焦点卡（其余子任务直接通过上方子任务胶囊切换）。
                primaryWaves = Array(focusedWaves.prefix(1))
            }
        }
        let workspaceConflicts = workspace.fileConflicts ?? []
        // 只要工作区处于忙碌态且存在并发文件撞车（含跨 Agent 异构碰撞），即在顶部挂出可操作的防撞横幅，
        // 同时通过 suppressFileConflictGuardrail 抑制卡片内重复提醒。
        let showWorkspaceConflictBanner = workspace.hasActiveFileConflict

        return VStack(alignment: .leading, spacing: 8) {
            if let req = workspace.multicaRequirement {
                MulticaRequirementStrip(
                    req: req,
                    waves: focusedWaves,
                    visibleTree: visibleTree,
                    displayedWave: primaryWaves.first,
                    selectedIssueId: $selectedMulticaIssueId,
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

            if primaryWaves.isEmpty {
                emptyWavesHint
            } else {
                let showsMulticaStrip = workspace.multicaRequirement != nil
                    && (visibleTree.count > 1 || primaryWaves.first?.multicaIssue == nil)
                ForEach(Array(primaryWaves.enumerated()), id: \.element.id) { item in
                    // 仅运行中的焦点卡才允许回落继承工作区级运行时告警 / 纠偏建议；
                    // 已确定性收口完成（!isRunning）的卡片绝不继承同工作区其他会话或残留的 stalled 告警。
                    let runtimeFallbacks = Self.resolvedRuntimeFallbacks(
                        for: item.element,
                        in: workspace,
                        isPrimaryWave: item.offset == 0
                    )
                    WaveCard(
                        store: store,
                        wave: item.element,
                        isFocusCard: true,
                        alertBannerFallback: runtimeFallbacks.alertBanner,
                        guidanceFallback: runtimeFallbacks.guidance,
                        workspaceFileConflicts: workspace.isBusy ? workspaceConflicts : nil,
                        workspaceConflictPrompt: workspace.isBusy ? workspace.activeConflictPrompt : nil,
                        suppressFileConflictGuardrail: showWorkspaceConflictBanner,
                        allowsOnboardingBubble: item.offset == 0,
                        multicaBannerIdentifier: nil,
                        multicaBannerTitle: nil,
                        hasMulticaRequirementRail: showsMulticaStrip
                    )
                }
            }
        }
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

    /// Multica 需求聚合工作区空闲态：按子 Issue 标识去重，展示最多 4 个不同子 Issue 的最新交付卡；
    /// 同一子 Issue 的多次唤醒只保留最新一轮，兼顾需求全貌与灵动岛精简度。
    private func distinctMulticaFocusWaves(in waves: [WorkWave], limit: Int) -> [WorkWave] {
        guard !waves.isEmpty else { return [] }
        var seenIssues = Set<String>()
        var picked: [WorkWave] = []
        for wave in waves {
            let issueKey = wave.multicaIssue?.identifier?.trimmingCharacters(in: .whitespacesAndNewlines)
                ?? wave.multicaIssue?.issueId.trimmingCharacters(in: .whitespacesAndNewlines)
                ?? ""
            let dedupKey = issueKey.isEmpty ? "single" : issueKey
            if seenIssues.insert(dedupKey).inserted {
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

    private var emptyWavesHint: some View {
        HStack(spacing: 6) {
            Image(systemName: "hourglass")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(PulsePalette.tertiaryText)
            Text("这个项目刚接入，还没有形成任务。Agent 动起来后这里会长出具体任务卡。")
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
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .center, spacing: 7) {
                Image(systemName: "tray")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)
                Text("监听已就绪，等待 AI 开始工作")
                    .font(NotchTypography.compactTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                Spacer(minLength: 0)
            }

            Text("在任意项目目录里运行一次 AI 编程工具，工作进展会自动出现在这里。")
                .font(NotchTypography.rowSecondaryRegular)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.secondaryText)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(drawerCardBackground(radius: 12))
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
                .padding(.bottom, 34)
                .transition(.opacity)
                .allowsHitTesting(false)
        }
    }
}

// MARK: - Multica 需求概览条

enum MulticaNodeLiveStatus: Equatable {
    case running(hasRedAlert: Bool, hasWaitingUser: Bool)
    case localDone
    case completed
    case pending
}

enum MulticaIssueWaveMatcher {
    static func multicaContext(_ ctx: MulticaIssueContext?, matches node: MulticaIssueNode) -> Bool {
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

    static func wave(_ wave: WorkWave, matches node: MulticaIssueNode) -> Bool {
        if let waveIssue = wave.multicaIssue {
            return multicaContext(waveIssue, matches: node)
        }
        return wave.workers.contains { multicaContext($0.multicaIssue, matches: node) }
    }

    static func status(for node: MulticaIssueNode, in waves: [WorkWave]) -> MulticaNodeLiveStatus {
        let matchedWaves = waves.filter { wave($0, matches: node) }
        let runningWaves = matchedWaves.filter(\.isRunning)
        if !runningWaves.isEmpty {
            let hasRedAlert = runningWaves.contains { $0.hasVisibleRedAlert() }
            let hasWaitingUser = runningWaves.contains(where: \.hasWaitingUser)
            return .running(hasRedAlert: hasRedAlert, hasWaitingUser: hasWaitingUser)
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

struct MulticaRequirementStrip: View {
    let req: MulticaIssueContext
    let waves: [WorkWave]
    let visibleTree: [MulticaIssueNode]
    let displayedWave: WorkWave?
    @Binding var selectedIssueId: String?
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
        Self.nonEmpty(req.rootTitle) ?? Self.nonEmpty(req.title) ?? "Multica 协作任务"
    }

    private var boardURL: String? {
        Self.nonEmpty(req.rootIssueUrl) ?? Self.nonEmpty(req.issueUrl)
    }

    /// 右上角唯一跳转链接：聚焦具体子单时直达该子单，处于并行概览或无子单链接时打开父看板。
    static func resolvedTopRightURL(
        req: MulticaIssueContext,
        activeNode: MulticaIssueNode?,
        displayedWave: WorkWave?
    ) -> String? {
        if let activeNode {
            if let displayedWave,
               MulticaIssueWaveMatcher.wave(displayedWave, matches: activeNode),
               let directUrl = Self.nonEmpty(displayedWave.multicaIssue?.issueUrl) {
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

    /// 清理子单短标题：去掉冗余的「执行：/处理：」前缀及括号内的长仓库名，避免切页标签在关键位置被截断。
    static func compactNodeTitle(_ rawTitle: String) -> String {
        var text = singleLinePrompt(rawTitle)
        for prefix in ["执行：", "执行:", "处理：", "处理:"] {
            if text.hasPrefix(prefix) {
                text = String(text.dropFirst(prefix.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
        }
        if let parenIdx = text.firstIndex(where: { $0 == "(" || $0 == "（" }) {
            let head = text[..<parenIdx].trimmingCharacters(in: .whitespacesAndNewlines)
            if !head.isEmpty {
                text = head
            }
        }
        if text.count > 14 {
            return String(text.prefix(14)) + "…"
        }
        return text
    }

    /// 诚实的子单进度摘要：明确区分「已关单」与「本机跑完待验收」，杜绝双打钩却显示 0/2 完成的矛盾。
    static func progressSummaryText(visibleTree: [MulticaIssueNode], waves: [WorkWave]) -> String {
        let total = visibleTree.count
        guard total > 1 else { return "" }
        var runningCount = 0
        var closedCount = 0
        var localDoneCount = 0
        for node in visibleTree {
            switch MulticaIssueWaveMatcher.status(for: node, in: waves) {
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

    var body: some View {
        let activeNode: MulticaIssueNode? = selectedIssueId.flatMap { id in
            visibleTree.first(where: { $0.id == id })
        }
        let runningSubIssueCount = visibleTree.filter {
            if case .running = MulticaIssueWaveMatcher.status(for: $0, in: waves) {
                return true
            }
            return false
        }.count
        let showParallelOverviewPill = visibleTree.count > 1 && runningSubIssueCount >= 2
        let autoHighlightedNode: MulticaIssueNode? = {
            guard activeNode == nil, !showParallelOverviewPill, let displayedWave else {
                return nil
            }
            return visibleTree.first(where: {
                MulticaIssueWaveMatcher.wave(displayedWave, matches: $0)
            })
        }()
        let effectiveDisplayNode = activeNode ?? autoHighlightedNode

        if visibleTree.count > 1 {
            // 无外框统一分段 Tab 底座（同心圆角 9pt 外槽 / 7pt 内滑块），让「全部」与各子单清晰呈现可点击切换感
            HStack(alignment: .center, spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        if showParallelOverviewPill {
                            parallelRunningTab(count: runningSubIssueCount, isSelected: activeNode == nil)
                        }
                        ForEach(visibleTree, id: \.id) { node in
                            let isHighlighted = effectiveDisplayNode?.id == node.id
                            issueNodeTab(node, isSelected: isHighlighted)
                        }
                    }
                    .padding(2)
                    .background(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(Color.white.opacity(0.035))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .strokeBorder(Color.white.opacity(0.07), lineWidth: 0.5)
                    )
                }

                let topRightURL = Self.resolvedTopRightURL(
                    req: req,
                    activeNode: effectiveDisplayNode,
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
                    .help("在浏览器打开 \(effectiveDisplayNode?.identifier ?? rootIdentifier ?? "Multica")")
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 28, alignment: .leading)
        } else if displayedWave?.multicaIssue == nil {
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
                    .help("在浏览器打开 \(rootIdentifier ?? "Multica") 需求看板")
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 24, alignment: .leading)
        }
    }

    private func parallelRunningTab(count: Int, isSelected: Bool) -> some View {
        let tabId = "__parallel__"
        let isHovered = hoveredTabId == tabId
        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                selectedIssueId = nil
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "square.grid.2x2")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                Text("全部")
                    .font(isSelected ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary)
                    .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .lineLimit(1)
                Text("\(count)")
                    .font(NotchTypography.rowSecondaryMono)
                    .monospacedDigit()
                    .foregroundStyle(isSelected ? PulsePalette.bodyText : PulsePalette.metaText)
                    .lineLimit(1)
            }
            .padding(.horizontal, 8)
            .frame(height: 26)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(
                        isSelected
                            ? Color.white.opacity(0.11)
                            : (isHovered ? Color.white.opacity(0.06) : Color.clear)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(
                        isSelected ? Color.white.opacity(0.16) : Color.clear,
                        lineWidth: 0.75
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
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
        .help("切换为全部视图，同时查看 \(count) 个运行中的子任务")
    }

    private func issueNodeTab(_ node: MulticaIssueNode, isSelected: Bool) -> some View {
        let liveStatus = MulticaIssueWaveMatcher.status(for: node, in: waves)
        let shortTitle = Self.compactNodeTitle(node.title)
        let trimmedId = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        let nodeLabel = trimmedId.isEmpty ? node.title : trimmedId
        let isHovered = hoveredTabId == node.id
        let isRunning: Bool = {
            if case .running = liveStatus { return true }
            return false
        }()
        let textColor: Color = (isRunning || isSelected)
            ? PulsePalette.primaryText
            : (isHovered ? PulsePalette.bodyText : PulsePalette.secondaryText)
        let statusTooltip: String = {
            switch liveStatus {
            case .running:
                return "\(nodeLabel) · 本机运行中"
            case .localDone:
                return "\(nodeLabel) · 本机已跑完（待验收 / 未关单）"
            case .completed:
                return "\(nodeLabel) · 已关单"
            case .pending:
                return "\(nodeLabel) · 本机未执行"
            }
        }()

        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                selectedIssueId = (selectedIssueId == node.id) ? nil : node.id
            }
        } label: {
            HStack(spacing: 6) {
                issueNodeStatusIndicator(liveStatus)
                    .frame(width: 10, alignment: .center)

                if !trimmedId.isEmpty {
                    Text(trimmedId)
                        .font(NotchTypography.rowSecondaryMono)
                        .monospacedDigit()
                        .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                        .lineLimit(1)
                }

                if !shortTitle.isEmpty {
                    if !trimmedId.isEmpty {
                        Text("·")
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.tertiaryText)
                    }
                    Text(shortTitle)
                        .font(isSelected ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary)
                        .foregroundStyle(textColor)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 26)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(
                        isSelected
                            ? Color.white.opacity(0.11)
                            : (isHovered ? Color.white.opacity(0.06) : Color.clear)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(
                        isSelected ? Color.white.opacity(0.16) : Color.clear,
                        lineWidth: 0.75
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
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

    @ViewBuilder
    private func issueNodeStatusIndicator(_ status: MulticaNodeLiveStatus) -> some View {
        switch status {
        case .running(let hasRedAlert, let hasWaitingUser):
            let dotColor: Color = hasRedAlert
                ? PulsePalette.coral
                : (hasWaitingUser ? PulsePalette.amber : PulsePalette.emerald)
            Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)
        case .localDone:
            Image(systemName: "circle")
                .font(.system(size: 7, weight: .semibold))
                .foregroundStyle(Color.white.opacity(0.45))
        case .completed:
            Image(systemName: "checkmark")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PulsePalette.emerald.opacity(0.88))
        case .pending:
            Circle()
                .fill(Color.white.opacity(0.24))
                .frame(width: 4, height: 4)
        }
    }

    static func formattedNodeLabel(_ node: MulticaIssueNode) -> String {
        let shortTitle = compactNodeTitle(node.title)
        let trimmedId = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        if shortTitle.isEmpty { return trimmedId }
        if trimmedId.isEmpty { return shortTitle }
        return "\(trimmedId) · \(shortTitle)"
    }
}

/// 独立隔离的纵向滚动容器：
/// 1. macOS 15+ 使用原生 `.onScrollGeometryChange(for: DrawerVerticalScrollEdgeState.self)`，
///    仅在「到达/离开顶部或底部」的布尔值翻转时更新状态，滚动过程中零 SwiftUI 重绘，保持原生 120Hz 丝滑度；
/// 2. 直接用 `contentSize - containerSize - contentOffset` 计算剩余距离，滚到底部立即隐藏渐隐与「下滑查看更多」提示。
private struct DrawerVerticalScrollContainer<Content: View>: View {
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
            .overlay(alignment: .bottom) { bottomFade }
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

    private var bottomFade: some View {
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
        .opacity(edgeState.canScrollDown ? 1 : 0)
        .animation(reduceMotion ? nil : NotchMotion.hover, value: edgeState.canScrollDown)
        .allowsHitTesting(false)
    }
}
