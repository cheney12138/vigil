import SwiftUI
import Foundation

// ============================================================================
// ExpandedDrawerView — 展开态：项目工作台（宽 610 × 高度随内容自适应 240–540）
//
// 信息层级（从上到下，全部面向用户语言，不出现任何内部工程术语）：
//   1. 顶栏（DrawerHeaderView）：品牌 Logo + 连接状态 + 项目 Tab + Pin / 刷新 / 收起
//   2. 焦点任务卡（WaveCard）：优先展示在跑的波次，全部空闲时取最新一条。
//   3. 交互置顶（v0.9）：有待处理的权限确认 / 问答请求时，交互卡钉在滚动内容最顶部。
//   4. 近期记录：还有更早的历史波次时，焦点卡下方一行「▸ 近期记录（N）」。
//   5. 兜底：未连接 / 空会话引导（含一键复制启动命令）+ 底部 toast 浮层。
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

struct ExpandedDrawerView: View {
    let store: PulseStore
    let metrics: NotchMetrics
    let onCollapse: () -> Void

    private static let drawerCommand = "npm run replay -- daemon --llm auto"
    /// 灵动岛高度有限：旧版会话视图只展示最近 4 轮，更早的收敛成一行提示。
    private static let maxVisibleTurns = 4
    /// 焦点卡之下最多再展开 3 条历史波次（默认全部收起）。
    private static let maxHistoryWaves = 3
    /// 顶栏下方那条 0.75pt 分隔线。
    private static let headerHairlineHeight: CGFloat = 0.75

    @State private var measuredContentHeight: CGFloat = 0
    @State private var measuredHeaderHeight: CGFloat = drawerHeaderHeightFallback
    /// 历史波次折叠条：默认收起（切项目时自动重置为 false，见 body 的 onChange）。
    @State private var showHistoryWaves = false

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
                    // v0.9：交互请求永远置顶 —— 等待用户点头的事最急，不能被任务卡挤到折叠区。
                    if !store.pendingInteractions.isEmpty {
                        InteractionPromptCard(store: store, requests: store.pendingInteractions)
                    }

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
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(sectionHeightReader(DrawerScrollContentHeightKey.self))
            }
        }
        .padding(.top, topInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .overlay(alignment: .bottom) { toastLayer }
        .animation(.spring(response: 0.28, dampingFraction: 0.9), value: store.toastMessage)
        .onChange(of: store.selectedWorkspaceId) { _, _ in
            // 切项目时历史折叠区自动收起：每个项目默认都是「一张焦点卡」的紧致形态。
            showHistoryWaves = false
        }
        .onPreferenceChange(DrawerHeaderHeightKey.self) { height in
            guard height > 0, abs(height - measuredHeaderHeight) >= 0.5 else { return }
            measuredHeaderHeight = height
            reportDesiredHeight()
        }
        .onPreferenceChange(DrawerScrollContentHeightKey.self) { height in
            guard abs(height - measuredContentHeight) >= 0.5 else { return }
            measuredContentHeight = height
            reportDesiredHeight()
        }
    }

    // MARK: - 高度自适应

    /// 静默测高：只在背后量尺寸，不占布局、不拦截点击。
    private func sectionHeightReader<K: PreferenceKey>(_ key: K.Type) -> some View where K.Value == CGFloat {
        GeometryReader { proxy in
            Color.clear.preference(key: key, value: proxy.size.height)
        }
    }

    /// 把「顶栏 + 内容 + 上下间距」的真实总高回调给 store。
    /// 无内容（空态引导）时直接落到最小高度 240，不再把窗口撑成大黑框。
    private func reportDesiredHeight() {
        let hasContent = store.selectedWorkspace != nil || store.selectedSession != nil
        // 注意：DrawerScrollContentHeightKey 挂在 .padding(.top/.bottom) 之后，
        // measuredContentHeight 已含上下内边距，绝不能再重复叠加。
        let total: CGFloat = hasContent
            ? topInset
                + measuredHeaderHeight
                + Self.headerHairlineHeight
                + measuredContentHeight
            : NotchGeometry.minExpandedHeight

        let clamped = min(
            max(total, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
        MainActor.assumeIsolated {
            store.updateDesiredExpandedHeight(clamped)
        }
    }

    // MARK: - 活跃任务卡全展 + 折叠的近期记录（项目级主体）

    /// 任务区主结构（v0.9 核心修复）：
    /// - **同时跑 2 个独立对话时，2 张活跃卡并列直出** —— 绝不把第 2 个在跑的任务
    ///   藏进「近期记录」，用户根本不该为了看见活干到哪了去展开折叠区；
    /// - 只有全部空闲时才回到「一张焦点卡」的紧致形态；
    /// - 已结束的波次全部进「近期记录」，默认收起。
    private func wavesSection(for workspace: WorkspaceSummary) -> some View {
        let runningWaves = workspace.waves.filter(\.isRunning)
        let primaryWaves: [WorkWave]
        let historyWaves: [WorkWave]
        if !runningWaves.isEmpty {
            primaryWaves = runningWaves
            historyWaves = workspace.waves.filter { !$0.isRunning }
        } else {
            primaryWaves = Array(workspace.waves.prefix(1))
            historyWaves = Array(workspace.waves.dropFirst())
        }
        // 告警 / 干预建议只保留一份：第一张活跃卡自己没有的就拿工作区级 / 其它波次的补上。
        let guidanceFallback = workspace.steeringGuidance ?? latestGuidance(in: workspace)
        let alertFallback = alertFallbackText(in: workspace)
        let workspaceConflicts = workspace.fileConflicts ?? []
        // 单张活跃卡时把并发撞车直接收进卡片内统一的异常纠偏区，避免卡片外再挂一条红框导致多个复制按钮；
        // 仅当同一工作区有 ≥2 张并列活跃卡跨卡撞车时，才在顶部挂全局并发撞车横幅。
        let showWorkspaceConflictBanner = workspace.isBusy
            && !workspaceConflicts.isEmpty
            && runningWaves.count > 1

        return VStack(alignment: .leading, spacing: 8) {
            if showWorkspaceConflictBanner {
                FileConflictBanner(
                    conflicts: workspaceConflicts,
                    activeConflictPrompt: workspace.activeConflictPrompt,
                    onCopyPrompt: { prompt in
                        store.copyToClipboard(prompt, toast: "冲突协调指令已复制 ✓")
                    }
                )
            }

            if primaryWaves.isEmpty {
                emptyWavesHint
            } else {
                ForEach(Array(primaryWaves.enumerated()), id: \.element.id) { item in
                    WaveCard(
                        store: store,
                        wave: item.element,
                        isFocusCard: true,
                        alertBannerFallback: item.offset == 0 ? alertFallback : nil,
                        guidanceFallback: guidanceFallback,
                        workspaceFileConflicts: workspace.isBusy ? workspaceConflicts : nil,
                        workspaceConflictPrompt: workspace.isBusy ? workspace.activeConflictPrompt : nil,
                        suppressFileConflictGuardrail: showWorkspaceConflictBanner
                    )
                }

                if !historyWaves.isEmpty {
                    historyToggle(count: historyWaves.count)

                    if showHistoryWaves {
                        ForEach(Array(historyWaves.prefix(Self.maxHistoryWaves).enumerated()), id: \.element.id) { item in
                            WaveCard(store: store, wave: item.element)
                        }
                        if historyWaves.count > Self.maxHistoryWaves {
                            foldedHint("已折叠更早的 \(historyWaves.count - Self.maxHistoryWaves) 个任务")
                        }
                    }
                }
            }
        }
    }

    /// 最新一波的干预建议（波次级优先，回落到工作区级）。
    private func latestGuidance(in workspace: WorkspaceSummary) -> SteeringGuidance? {
        for wave in workspace.waves {
            if let guidance = wave.steeringGuidance { return guidance }
        }
        return nil
    }

    /// 默认只渲染一张焦点卡，所以「全项目唯一一条告警」得由它承担展示责任：
    /// 优先工作区级告警，其次从任意波次里拿第一条 —— 避免告警被埋在折叠掉的历史卡里。
    private func alertFallbackText(in workspace: WorkspaceSummary) -> String? {
        if let banner = readableWaveText(workspace.activeAlertBanner ?? "") { return banner }
        for wave in workspace.waves {
            if let banner = readableWaveText(wave.activeAlertBanner ?? "") { return banner }
        }
        return nil
    }

    /// 一行极轻盈的历史折叠切换条：默认收起，让整个灵动岛只占一张卡的高度。
    private func historyToggle(count: Int) -> some View {
        Button {
            withAnimation(.spring(response: 0.3, dampingFraction: 0.88)) {
                showHistoryWaves.toggle()
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: showHistoryWaves ? "chevron.down" : "chevron.right")
                    .font(.system(size: 6.5, weight: .bold))
                Text("近期记录（\(count)）")
                    .font(.system(size: 9, weight: .medium))
                Spacer(minLength: 0)
            }
            .foregroundStyle(PulsePalette.tertiaryText)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(showHistoryWaves ? "收起更早的任务" : "展开更早的 \(count) 个任务")
    }

    private var emptyWavesHint: some View {
        HStack(spacing: 6) {
            Image(systemName: "hourglass")
                .font(.system(size: 9, weight: .medium))
                .foregroundStyle(PulsePalette.tertiaryText)
            Text("这个项目刚接入，还没有形成任务。Agent 动起来后这里会长出具体任务卡。")
                .font(.system(size: 9.5))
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
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(PulsePalette.primaryText)
                Spacer(minLength: 6)
                if !turns.isEmpty {
                    Text("展示最新 \(visibleTurns.count) / 共 \(turns.count) 轮")
                        .font(.system(size: 8.5, weight: .medium))
                        .foregroundStyle(PulsePalette.tertiaryText)
                        .lineLimit(1)
                        .fixedSize()
                } else if !episodes.isEmpty {
                    Text("展示最新 \(visibleEpisodes.count) / 共 \(episodes.count) 个阶段")
                        .font(.system(size: 8.5, weight: .medium))
                        .foregroundStyle(PulsePalette.tertiaryText)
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
                        .font(.system(size: 9, weight: .medium))
                        .foregroundStyle(PulsePalette.tertiaryText)
                    Text("会话刚接入，还没有形成任务轮次。Agent 动起来后这里会长出 R01、R02 …")
                        .font(.system(size: 9.5))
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
            .font(.system(size: 8.5, weight: .medium))
            .foregroundStyle(PulsePalette.tertiaryText)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.top, 1)
    }

    // MARK: - 兜底引导 & 浮层

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 7) {
                Image(systemName: store.isConnected ? "tray" : "bolt.horizontal.circle")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(store.isConnected ? PulsePalette.secondaryText : PulsePalette.amber)
                Text(store.isConnected ? "Daemon 已连接，暂无活跃会话" : "未连接到 AgentPulse Daemon")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(PulsePalette.primaryText)
                Spacer(minLength: 0)
            }

            Text(store.isConnected
                 ? "在任意项目目录里跑一次 Agent（或重放一段历史），会话会自动出现在这里。"
                 : "在你的项目目录启动守护进程，灵动岛会自动连上本地 Unix Socket：")
                .font(.system(size: 9.5))
                .foregroundStyle(PulsePalette.secondaryText)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 6) {
                Text(Self.drawerCommand)
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 4)
                Button {
                    store.copyToClipboard(Self.drawerCommand, toast: "启动命令已复制 ✓")
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 7.5, weight: .bold))
                        Text("复制")
                            .font(.system(size: 9, weight: .semibold))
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

            HStack(spacing: 5) {
                Image(systemName: "network")
                    .font(.system(size: 8, weight: .medium))
                Text(store.socketPath)
                    .font(.system(size: 8.5, design: .monospaced))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
            }
            .foregroundStyle(PulsePalette.tertiaryText)

            Button {
                store.refreshSnapshot()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 8.5, weight: .bold))
                    Text("重新连接")
                        .font(.system(size: 9.5, weight: .semibold))
                }
                .foregroundStyle(PulsePalette.primaryText)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Capsule(style: .continuous).fill(PulsePalette.cardFillStrong))
                .contentShape(Capsule(style: .continuous))
            }
            .buttonStyle(.plain)

            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(drawerCardBackground(radius: 12))
    }

    @ViewBuilder
    private var toastLayer: some View {
        if let message = store.toastMessage, !message.isEmpty {
            Text(message)
                .font(.system(size: 10.5, weight: .semibold))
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
