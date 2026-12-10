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

/// 顶栏 + 分隔线实测高度。
private struct DrawerHeaderHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

/// 首帧尚未完成测量时的顶栏兜底高度。
private let drawerHeaderHeightFallback: CGFloat = 36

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
    /// 顶栏下方那条 0.75pt 分隔线。
    private static let headerHairlineHeight: CGFloat = 0.75

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var measuredContentHeight: CGFloat = 0
    @State private var measuredHeaderHeight: CGFloat = drawerHeaderHeightFallback
    @State private var heightReportTask: Task<Void, Never>?
    @State private var selectedMulticaIssueId: String? = nil
    @State private var lastAppliedFocusWorkspaceId: String? = nil
    @State private var showManualDaemonCommand: Bool = false

    /// 展开态内容需要避开屏幕顶部的物理刘海。
    private var topInset: CGFloat {
        metrics.hasNotch ? max(12, metrics.notchHeight + 6) : 16
    }

    // MARK: - Body

    var body: some View {
        VStack(spacing: 0) {
            DrawerHeaderView(store: store, onCollapse: onCollapse)
                .background(sectionHeightReader(DrawerHeaderHeightKey.self))

            Hairline()
                .padding(.horizontal, 18)

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 10) {
                    if let step = store.activeOnboardingStep,
                       step == .keyboardShortcuts || !hasVisibleFocusWaveCard {
                        OnboardingCoachmarkBubble(
                            step: step,
                            pointerEdge: .none,
                            onSkip: {
                                withAnimation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.88)) {
                                    store.dismissOnboardingGuide()
                                }
                            },
                            onNext: {
                                withAnimation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.88)) {
                                    store.advanceOnboardingStep()
                                }
                            },
                            onOpenSettingsTour: {
                                withAnimation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.88)) {
                                    store.dismissOnboardingGuide()
                                }
                                NotificationCenter.default.post(name: .vigilOpenSettingsTour, object: nil)
                            }
                        )
                        .transition(reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .top)))
                    }

                    // v0.9：交互请求永远置顶 —— 等待用户点头的事最急，不能被任务卡挤到折叠区。
                    if !store.pendingInteractions.isEmpty {
                        InteractionPromptCard(store: store, requests: store.pendingInteractions)
                    }

                    if store.focusMineOnly && store.displayWorkspaces.isEmpty && !store.workspaces.isEmpty {
                        emptyFilteredWorkspacesCard
                    } else if let workspace = store.selectedWorkspace {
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
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(sectionHeightReader(DrawerScrollContentHeightKey.self))
            }
        }
        .padding(.top, topInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .environment(\.vigilDrawerVisible, store.isExpanded)
        .overlay(alignment: .bottom) { toastLayer }
        .animation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.9), value: store.toastMessage)
        .animation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.88), value: store.activeOnboardingStep)
        .onAppear {
            consumePendingMulticaIssueFocus()
            triggerOnboardingIfNeeded()
        }
        .onChange(of: store.visualExpanded) { _, expanded in
            if expanded {
                triggerOnboardingIfNeeded()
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
                scheduleDesiredHeightReport()
            }
        }
        .onPreferenceChange(DrawerHeaderHeightKey.self) { height in
            guard height > 0, abs(height - measuredHeaderHeight) >= 0.5 else { return }
            measuredHeaderHeight = height
            scheduleDesiredHeightReport()
        }
        .onPreferenceChange(DrawerScrollContentHeightKey.self) { height in
            guard abs(height - measuredContentHeight) >= 0.5 else { return }
            measuredContentHeight = height
            scheduleDesiredHeightReport()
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
        if let tree = store.selectedWorkspace?.multicaRequirement?.issueTree,
           let matched = tree.first(where: {
               $0.id == trimmedFocus ||
               $0.identifier.caseInsensitiveCompare(trimmedFocus) == .orderedSame
           }) {
            selectedMulticaIssueId = matched.id
        } else {
            selectedMulticaIssueId = trimmedFocus
        }
        lastAppliedFocusWorkspaceId = store.selectedWorkspaceId
        store.pendingMulticaIssueFocusId = nil
    }

    private var hasVisibleFocusWaveCard: Bool {
        guard let workspace = store.selectedWorkspace else {
            return false
        }
        if let selectedId = selectedMulticaIssueId,
           let tree = workspace.multicaRequirement?.issueTree,
           let activeIssueNode = tree.first(where: { $0.id == selectedId }) {
            return workspace.waves.contains { MulticaIssueWaveMatcher.wave($0, matches: activeIssueNode) }
        }
        return !workspace.waves.isEmpty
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

    /// 合并同一布局周期的高度回调；仅在收起回弹途中冻结高度，
    /// 展开态及展开动画期间实时刷新真实内容高度，避免短内容先按旧高度撑大再回缩。
    private func scheduleDesiredHeightReport() {
        heightReportTask?.cancel()
        heightReportTask = Task { @MainActor in
            guard !(store.isAnimatingExpansion && !store.isExpanded) else { return }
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
                + Self.headerHairlineHeight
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

    // MARK: - 当下焦点任务卡（灵动岛只聚焦实时或最新一轮）

    /// 任务区主结构：
    /// - 有在跑任务时并列展示所有 `runningWaves`；
    /// - 全部空闲时只展示最新刚刚结束的那 1 张焦点卡（历史回放留给未来桌面 GUI）。
    private func wavesSection(for workspace: WorkspaceSummary) -> some View {
        let issueTree = workspace.multicaRequirement?.issueTree ?? []
        let activeIssueNode: MulticaIssueNode? = selectedMulticaIssueId.flatMap { selectedId in
            issueTree.first(where: { $0.id == selectedId })
        }
        let primaryWaves: [WorkWave]
        if let activeIssueNode {
            let matchedWaves = workspace.waves.filter { MulticaIssueWaveMatcher.wave($0, matches: activeIssueNode) }
            let matchedRunning = matchedWaves.filter(\.isRunning)
            primaryWaves = matchedRunning.isEmpty ? Array(matchedWaves.prefix(2)) : matchedRunning
        } else {
            let runningWaves = workspace.waves.filter(\.isRunning)
            if !runningWaves.isEmpty {
                primaryWaves = runningWaves
            } else if workspace.multicaRequirement != nil {
                primaryWaves = distinctMulticaFocusWaves(in: workspace.waves, limit: 4)
            } else {
                primaryWaves = Array(workspace.waves.prefix(1))
            }
        }
        // 告警 / 干预建议只保留一份：第一张活跃卡自己没有的就拿工作区级 / 其它波次的补上。
        let guidanceFallback = workspace.steeringGuidance ?? latestGuidance(in: workspace)
        let alertFallback = alertFallbackText(in: workspace)
        let workspaceConflicts = workspace.fileConflicts ?? []
        // 只要工作区处于忙碌态且存在并发文件撞车（含跨 Agent 异构碰撞），即在顶部挂出可操作的防撞横幅，
        // 同时通过 suppressFileConflictGuardrail 抑制卡片内重复提醒。
        let showWorkspaceConflictBanner = workspace.hasActiveFileConflict

        return VStack(alignment: .leading, spacing: 8) {
            if let req = workspace.multicaRequirement {
                let effectiveOwnership = workspace.ownership ?? req.ownership
                let effectiveOwnerName = Self.nonEmptyTrimmed(workspace.ownerName)
                    ?? Self.nonEmptyTrimmed(req.ownerName)
                MulticaRequirementStrip(
                    req: req,
                    waves: workspace.waves,
                    selectedIssueId: $selectedMulticaIssueId,
                    ownership: effectiveOwnership,
                    ownerName: effectiveOwnerName,
                    isClaimed: store.isWorkspaceClaimed(workspace),
                    onToggleClaim: {
                        store.toggleClaimWorkspace(workspace)
                    },
                    onOpenURL: { urlString in
                        store.openExternalURL(urlString)
                    }
                )
            }

            if showWorkspaceConflictBanner {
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
                if let activeIssueNode {
                    MulticaIssueEmptyCard(node: activeIssueNode)
                } else {
                    emptyWavesHint
                }
            } else {
                let bannerIdentifier: String? = workspace.multicaRequirement.flatMap { req in
                    Self.nonEmptyTrimmed(activeIssueNode?.identifier)
                        ?? Self.nonEmptyTrimmed(req.rootIdentifier)
                        ?? Self.nonEmptyTrimmed(req.identifier)
                }
                let bannerTitle: String? = workspace.multicaRequirement.flatMap { req in
                    Self.nonEmptyTrimmed(activeIssueNode?.title)
                        ?? Self.nonEmptyTrimmed(req.rootTitle)
                        ?? Self.nonEmptyTrimmed(req.title)
                }

                ForEach(Array(primaryWaves.enumerated()), id: \.element.id) { item in
                    WaveCard(
                        store: store,
                        wave: item.element,
                        isFocusCard: true,
                        alertBannerFallback: item.offset == 0 ? alertFallback : nil,
                        guidanceFallback: guidanceFallback,
                        workspaceFileConflicts: workspace.isBusy ? workspaceConflicts : nil,
                        workspaceConflictPrompt: workspace.isBusy ? workspace.activeConflictPrompt : nil,
                        suppressFileConflictGuardrail: showWorkspaceConflictBanner,
                        allowsOnboardingBubble: item.offset == 0,
                        multicaBannerIdentifier: bannerIdentifier,
                        multicaBannerTitle: bannerTitle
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

    /// 最新一波的干预建议（波次级优先，回落到工作区级）。
    private func latestGuidance(in workspace: WorkspaceSummary) -> SteeringGuidance? {
        for wave in workspace.waves {
            if let guidance = wave.steeringGuidance { return guidance }
        }
        return nil
    }

    /// 默认只渲染一张焦点卡，所以「全项目唯一一条告警」得由它承担展示责任：
    /// 优先工作区级告警，其次从任意波次里拿第一条 —— 避免告警被埋在更早波次里。
    private func alertFallbackText(in workspace: WorkspaceSummary) -> String? {
        if let banner = readableWaveText(workspace.activeAlertBanner ?? "") { return banner }
        for wave in workspace.waves {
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
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .fixedSize()
                } else if !episodes.isEmpty {
                    Text("展示最新 \(visibleEpisodes.count) / 共 \(episodes.count) 个阶段")
                        .font(NotchTypography.rowSecondary)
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
                    Text("会话刚接入，还没有形成任务轮次。Agent 动起来后这里会长出 R01、R02 …")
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

    private var emptyFilteredWorkspacesCard: some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "person.crop.circle.badge.checkmark")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(PulsePalette.sky.opacity(0.85))
                Text("当前没有归属你的任务（已隐藏 \(store.hiddenUnfocusedWorkspaceCount) 个其他任务）")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 6)

            Button {
                store.toggleFocusMineOnly()
            } label: {
                Text("查看全部任务")
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(PulsePalette.sky)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.sky.opacity(0.14))
                    )
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(PulsePalette.sky.opacity(0.30), lineWidth: 0.75)
                    )
                    .contentShape(Capsule(style: .continuous))
                    .fixedSize()
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(drawerCardBackground(radius: 10))
    }

    private var connectedEmptyCard: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .center, spacing: 7) {
                Image(systemName: "tray")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)
                Text("Daemon 已连接，暂无活跃会话")
                    .font(NotchTypography.compactTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                Spacer(minLength: 0)
            }

            Text("在任意项目目录里跑一次 Agent（或重放一段历史），会话会自动出现在这里。")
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
                Text("未连接到 Vigil Daemon")
                    .font(NotchTypography.compactTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                Spacer(minLength: 0)
            }

            Text("无需手动敲命令，点击下方按钮即可自动拉起本地守护进程并接入 Unix Socket。")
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
                            .font(.system(size: 9, weight: .bold))
                        Text(store.isDaemonActionInFlight ? "正在启动…" : "一键启动守护进程")
                            .font(NotchTypography.rowSecondaryStrong)
                    }
                    .foregroundStyle(Color(agentPulseHex: 0x071018))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4.5)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.emerald.opacity(store.isDaemonActionInFlight ? 0.55 : 0.94))
                    )
                    .contentShape(Capsule(style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(store.isDaemonActionInFlight)

                Button {
                    store.refreshSnapshot()
                } label: {
                    HStack(alignment: .center, spacing: 4) {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 9, weight: .bold))
                        Text("重新连接")
                            .font(NotchTypography.rowSecondaryStrong)
                    }
                    .foregroundStyle(PulsePalette.primaryText)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4.5)
                    .background(Capsule(style: .continuous).fill(PulsePalette.cardFillStrong))
                    .contentShape(Capsule(style: .continuous))
                }
                .buttonStyle(.plain)

                if store.daemonProbe.canManageLocally && !store.daemonProbe.launchAgentInstalled {
                    Button {
                        store.setLaunchAgentEnabled(true)
                    } label: {
                        Text("开启开机自启")
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.sky.opacity(store.isDaemonActionInFlight ? 0.45 : 0.90))
                            .padding(.horizontal, 4)
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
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
                    withAnimation(reduceMotion ? nil : .spring(response: 0.24, dampingFraction: 0.88)) {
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
                                    .font(.system(size: 9, weight: .bold))
                                Text("复制")
                                    .font(NotchTypography.microBadge)
                            }
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Capsule(style: .continuous).fill(PulsePalette.sky.opacity(0.16)))
                            .contentShape(Capsule(style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Color.black.opacity(0.35))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(PulsePalette.hairline, lineWidth: 1)
                    )

                    HStack(alignment: .center, spacing: 5) {
                        Image(systemName: "network")
                            .font(.system(size: 9, weight: .medium))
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
        if let message = store.toastMessage, !message.isEmpty {
            Text(message)
                .font(NotchTypography.rowPrimaryStrong)
                .foregroundStyle(PulsePalette.primaryText)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    Capsule(style: .continuous)
                        .fill(Color(red: 0.11, green: 0.12, blue: 0.16).opacity(0.96))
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

private struct MulticaRequirementStrip: View {
    let req: MulticaIssueContext
    let waves: [WorkWave]
    @Binding var selectedIssueId: String?
    let ownership: MulticaOwnership?
    let ownerName: String?
    let isClaimed: Bool
    let onToggleClaim: () -> Void
    let onOpenURL: (String) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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

    private var issueTreeNodes: [MulticaIssueNode] {
        req.issueTree ?? []
    }

    var body: some View {
        let tree = issueTreeNodes
        let activeNode: MulticaIssueNode? = selectedIssueId.flatMap { id in
            tree.first(where: { $0.id == id })
        }
        let displayIdentifier = activeNode.flatMap { Self.nonEmpty($0.identifier) } ?? rootIdentifier
        let displayTitle = activeNode.flatMap { Self.nonEmpty($0.title) } ?? rootTitle
        let targetURL = activeNode.flatMap { resolvedNodeURL(for: $0) } ?? boardURL

        VStack(alignment: .leading, spacing: 7) {
            // 第一行：当前聚焦 Issue 标识胶囊（可点击跳转）+ 标题 + 完成进度 + 看板直达
            HStack(spacing: 6) {
                let badgeLabel = HStack(spacing: 4) {
                    Image(systemName: "square.stack.3d.up.fill")
                        .font(.system(size: 9, weight: .semibold))
                    if let displayIdentifier {
                        Text(displayIdentifier)
                            .font(NotchTypography.microBadgeMonoStrong)
                    }
                    if targetURL != nil {
                        Image(systemName: "arrow.up.forward")
                            .font(.system(size: 8, weight: .bold))
                    }
                }
                .foregroundStyle(PulsePalette.sky)
                .padding(.horizontal, 6.5)
                .padding(.vertical, 2.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.14))
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(PulsePalette.sky.opacity(0.28), lineWidth: 0.75)
                )
                .contentShape(Capsule(style: .continuous))
                .fixedSize()

                if let targetURL {
                    Button {
                        onOpenURL(targetURL)
                    } label: {
                        badgeLabel
                    }
                    .buttonStyle(.plain)
                    .help("在浏览器打开 \(displayIdentifier ?? "Multica") 看板")
                } else {
                    badgeLabel
                }

                Text(displayTitle)
                    .font(NotchTypography.sectionHeader)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                if tree.count > 1 {
                    let completedCount = tree.filter(\.isCompleted).count
                    let runningCount = tree.filter {
                        if case .running = MulticaIssueWaveMatcher.status(for: $0, in: waves) {
                            return true
                        }
                        return false
                    }.count
                    let statsText = runningCount > 0
                        ? "\(runningCount) 运行中 · \(completedCount)/\(tree.count) 完成"
                        : "\(completedCount)/\(tree.count) 完成"
                    Text(statsText)
                        .font(.system(size: 9, weight: .medium, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.secondaryText)
                        .fixedSize()
                }

                if ownership != .mine {
                    if let ownerName, !ownerName.isEmpty {
                        Text("Owner · \(ownerName)")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: 96, alignment: .trailing)
                            .help("负责人：\(ownerName)")
                    }

                    Button {
                        onToggleClaim()
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: isClaimed ? "pin.fill" : "pin")
                                .font(.system(size: 8, weight: .semibold))
                            Text(isClaimed ? "已认领" : "认领")
                                .font(isClaimed ? NotchTypography.microBadge : NotchTypography.microBadgeMedium)
                        }
                        .foregroundStyle(isClaimed ? PulsePalette.sky : PulsePalette.secondaryText)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2.5)
                        .background(
                            Capsule(style: .continuous)
                                .fill(isClaimed ? PulsePalette.sky.opacity(0.15) : Color.white.opacity(0.05))
                        )
                        .overlay(
                            Capsule(style: .continuous)
                                .stroke(
                                    isClaimed ? PulsePalette.sky.opacity(0.34) : Color.white.opacity(0.14),
                                    lineWidth: 0.75
                                )
                        )
                        .contentShape(Capsule(style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(isClaimed ? "点击取消认领" : "认领后在「只看我的」中会持续显示")
                }

                if displayIdentifier == nil, let targetURL {
                    Button {
                        onOpenURL(targetURL)
                    } label: {
                        HStack(spacing: 2.5) {
                            Text("看板")
                                .font(NotchTypography.microBadge)
                            Image(systemName: "arrow.up.forward")
                                .font(.system(size: 8, weight: .bold))
                        }
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 2.5)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.14))
                        )
                        .overlay(
                            Capsule(style: .continuous)
                                .stroke(PulsePalette.sky.opacity(0.28), lineWidth: 0.75)
                        )
                        .contentShape(Capsule(style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .fixedSize()
                    .help("在浏览器打开 \(displayIdentifier ?? "Multica") 看板")
                }
            }

            // 第二行：存在父子多 Issue 拆解时展示岛内 Tab 切换链（仅切换不外跳）
            if tree.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 5) {
                        allIssuesPill(isSelected: activeNode == nil)
                        ForEach(tree, id: \.id) { node in
                            issueNodePill(node, isSelected: activeNode?.id == node.id)
                        }
                    }
                    .padding(.vertical, 1)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.white.opacity(0.038))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 1)
        )
    }

    private func allIssuesPill(isSelected: Bool) -> some View {
        Button {
            withAnimation(reduceMotion ? nil : .spring(response: 0.24, dampingFraction: 0.88)) {
                selectedIssueId = nil
            }
        } label: {
            Text("全部")
                .font(isSelected ? NotchTypography.microBadge : NotchTypography.microBadgeMedium)
                .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                .lineLimit(1)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(
                    Capsule(style: .continuous)
                        .fill(isSelected ? PulsePalette.sky.opacity(0.15) : Color.white.opacity(0.05))
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(isSelected ? PulsePalette.sky.opacity(0.36) : Color.white.opacity(0.08), lineWidth: 0.75)
                )
                .contentShape(Capsule(style: .continuous))
                .fixedSize()
        }
        .buttonStyle(.plain)
        .help("查看全部子 Issue 概览")
    }

    private func issueNodePill(_ node: MulticaIssueNode, isSelected: Bool) -> some View {
        let liveStatus = MulticaIssueWaveMatcher.status(for: node, in: waves)
        let pillLabel = formattedNodeLabel(node)
        let nodeLabel = node.identifier.isEmpty ? node.title : node.identifier
        let isRunning: Bool = {
            if case .running = liveStatus { return true }
            return false
        }()
        let textColor: Color = (isRunning || isSelected) ? PulsePalette.primaryText : PulsePalette.secondaryText
        let tooltipText: String = {
            switch liveStatus {
            case .running:
                return "\(nodeLabel) · 本机运行中"
            case .localDone:
                return "\(nodeLabel) · 本机已结束（工单未关单）"
            case .completed:
                return "\(nodeLabel) · 已完成"
            case .pending:
                return "\(nodeLabel) · 本机未执行"
            }
        }()

        return Button {
            withAnimation(reduceMotion ? nil : .spring(response: 0.24, dampingFraction: 0.88)) {
                selectedIssueId = (selectedIssueId == node.id) ? nil : node.id
            }
        } label: {
            HStack(spacing: 4) {
                issueNodeStatusIndicator(liveStatus)
                Text(pillLabel)
                    .font(isSelected ? NotchTypography.microBadge : NotchTypography.microBadgeMedium)
                    .foregroundStyle(textColor)
                    .lineLimit(1)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(
                Capsule(style: .continuous)
                    .fill(isSelected ? PulsePalette.sky.opacity(0.15) : Color.white.opacity(0.05))
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(isSelected ? PulsePalette.sky.opacity(0.36) : Color.white.opacity(0.08), lineWidth: 0.75)
            )
            .contentShape(Capsule(style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .help(tooltipText)
    }

    @ViewBuilder
    private func issueNodeStatusIndicator(_ status: MulticaNodeLiveStatus) -> some View {
        switch status {
        case .running(let hasRedAlert, let hasWaitingUser):
            let dotColor: Color = hasRedAlert
                ? PulsePalette.coral
                : (hasWaitingUser ? PulsePalette.amber : PulsePalette.emerald)
            StatusDot(color: dotColor, size: 5, glowing: true)
        case .localDone:
            Image(systemName: "checkmark")
                .font(.system(size: 8, weight: .semibold))
                .foregroundStyle(Color.white.opacity(0.55))
        case .completed:
            Image(systemName: "checkmark")
                .font(.system(size: 8, weight: .semibold))
                .foregroundStyle(PulsePalette.emerald.opacity(0.80))
        case .pending:
            Circle()
                .fill(Color.white.opacity(0.28))
                .frame(width: 4.5, height: 4.5)
        }
    }

    private func formattedNodeLabel(_ node: MulticaIssueNode) -> String {
        let cleaned = singleLinePrompt(node.title)
        let shortTitle = cleaned.count > 14 ? String(cleaned.prefix(14)) + "…" : cleaned
        if shortTitle.isEmpty { return node.identifier }
        if node.identifier.isEmpty { return shortTitle }
        return "\(node.identifier) · \(shortTitle)"
    }

    private func resolvedNodeURL(for node: MulticaIssueNode) -> String? {
        let nodeId = node.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !nodeId.isEmpty else { return nil }
        if nodeId == req.rootIssueId, let url = Self.nonEmpty(req.rootIssueUrl) {
            return url
        }
        if nodeId == req.issueId, let url = Self.nonEmpty(req.issueUrl) {
            return url
        }
        guard let base = Self.nonEmpty(req.rootIssueUrl) ?? Self.nonEmpty(req.issueUrl),
              let parsed = URL(string: base) else {
            return nil
        }
        let last = parsed.lastPathComponent
        guard !last.isEmpty, last != "/" else { return base }
        return parsed.deletingLastPathComponent().appendingPathComponent(nodeId).absoluteString
    }
}

/// 当用户点击某个暂未产生本机执行波次的 Multica 子 Issue Tab 时展示的紧凑只读状态卡。
private struct MulticaIssueEmptyCard: View {
    let node: MulticaIssueNode

    private var statusText: String {
        if node.isCompleted { return "已完成" }
        if node.isInProgress { return "远端进行中" }
        return "待执行"
    }

    private var statusColor: Color {
        if node.isCompleted { return PulsePalette.emerald }
        return PulsePalette.secondaryText
    }

    private var cleanIdentifier: String? {
        let trimmed = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private var cleanAssignee: String? {
        guard let raw = node.assignee else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if let cleanIdentifier {
                    Text(cleanIdentifier)
                        .font(NotchTypography.rowSecondaryMonoStrong)
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.12))
                        )
                }

                HStack(spacing: 4) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 5, height: 5)
                    Text(statusText)
                        .font(NotchTypography.microBadge)
                        .foregroundStyle(statusColor)
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    Capsule(style: .continuous)
                        .fill(statusColor.opacity(0.12))
                )

                Spacer(minLength: 4)

                if let cleanAssignee {
                    HStack(spacing: 3) {
                        Image(systemName: "person.fill")
                            .font(.system(size: 8, weight: .medium))
                        Text(cleanAssignee)
                            .font(NotchTypography.microBadgeMedium)
                    }
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                }
            }

            Text(node.title.isEmpty ? "未命名需求节点" : node.title)
                .font(NotchTypography.sectionHeader)
                .foregroundStyle(PulsePalette.primaryText)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 5) {
                Image(systemName: "info.circle")
                    .font(.system(size: 9, weight: .medium))
                Text("该 Issue 暂无本机执行记录，点击上方看板可查看线上详情")
                    .font(NotchTypography.rowSecondaryRegular)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(PulsePalette.secondaryText)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(drawerCardBackground(radius: 10))
    }
}
