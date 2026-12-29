import SwiftUI
import Foundation

// ============================================================================
// DrawerHeaderView — 展开抽屉顶栏：项目 Tab + 控制按钮
//
// macOS 26 避坑：不使用 `.compositingGroup()` 与 `.blur(...)`；
// 内部 Logo 一律保持静止（isProcessing: false）。
// ============================================================================

enum WorkspaceTabIndicatorTone: Equatable {
    case alert
    case waitingUser
    case watch
    case running
    case settled
}

struct WorkspaceTabIndicatorStyle: Equatable {
    let tone: WorkspaceTabIndicatorTone
    let dotColor: Color
    let accentTint: Color?
    let dotGlowing: Bool
    let badgeColor: Color
    let statusText: String
}

struct DrawerHeaderView: View {
    let store: PulseStore
    let onCollapse: () -> Void
    var horizontalEarInset: CGFloat = NotchShape.expandedEarWidth
    var titleBarDragEnabled: Bool = false
    var onTitleBarDoubleClick: (() -> Void)? = nil
    var onTitleBarPressStarted: (() -> Void)? = nil
    var onTitleBarDragStarted: (() -> Void)? = nil
    var onTitleBarDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)? = nil
    var onTitleBarDragEnded: (() -> Void)? = nil

    private var showsClearableButtonInTrailingGroup: Bool {
        titleBarDragEnabled
            && !(store.workspaces.isEmpty && store.notchState == nil)
            && store.hasClearableCompletedWorkspaces
    }

    private var hasVisibleTopSwitcherContent: Bool {
        if store.workspaces.isEmpty {
            return store.notchState == nil && store.topLevelSessions.count > 1
        }
        return !uniqueWorkspaces.isEmpty || store.hasClearableCompletedWorkspaces
    }

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            // 左中区（项目 / 作用域上下文导航）：纯平哑光原生滑块（零高光、零渐变、零光晕）
            if hasVisibleTopSwitcherContent {
                topSwitcher
                if showsClearableButtonInTrailingGroup {
                    Spacer().frame(width: 4)
                } else {
                    Spacer(minLength: 8)
                }
            } else if titleBarDragEnabled {
                HStack(spacing: 6) {
                    Circle()
                        .fill(store.isConnected ? PulsePalette.emerald : PulsePalette.tertiaryText)
                        .frame(width: 6, height: 6)
                    Text("Vigil")
                        .font(NotchTypography.rowSecondaryStrong)
                        .foregroundStyle(PulsePalette.secondaryText)
                }
                .allowsHitTesting(false)
                Spacer(minLength: 8)
            } else {
                Spacer(minLength: 0)
            }

            // 右区（高置信沉淀角标 + 收起控制，全栏严格垂直居中）
            HStack(spacing: 4) {
                if store.unreadDistillCandidateCount > 0 {
                    DistillCandidateBadgeButton(count: store.unreadDistillCandidateCount) {
                        openExperienceDistillSettings()
                    }
                }
                HeaderCollapseIconButton(
                    systemName: "chevron.up",
                    help: titleBarDragEnabled ? "收起为静默长条" : "收起",
                    action: onCollapse
                )
            }
            .fixedSize()
        }
        .frame(height: 28, alignment: .center)
        .padding(.horizontal, horizontalEarInset > 0 ? (horizontalEarInset + 6) : 14)
        .background {
            if titleBarDragEnabled {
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
        }
    }

    private func openExperienceDistillSettings() {
        store.requestOpenAutoCaptureFeed()
        onCollapse()
        if NSApp?.delegate is AppDelegate {
            store.pendingExpandRetrospectiveSection = true
            NotificationCenter.default.post(name: .vigilOpenExperienceWorkshop, object: nil)
        } else {
            store.requestOpenSettings(
                tab: .savingsAndCleanup,
                workshopSubtab: .rulesAndCleanup,
                rulesCleanupFilter: .pendingReview,
                expandRetrospective: true
            )
        }
    }

    /// 顶部切换栏的数据源：优先项目 Tab，旧版 daemon 回落会话胶囊。
    @ViewBuilder
    private var topSwitcher: some View {
        if store.workspaces.isEmpty && store.notchState == nil {
            sessionSwitcher
        } else {
            workspaceSwitcher
        }
    }

    // MARK: - 项目工作区 Tab（同名项目永不重复）

    private var workspaceSwitcher: some View {
        HStack(alignment: .center, spacing: showsClearableButtonInTrailingGroup ? 0 : 8) {
            if !uniqueWorkspaces.isEmpty {
                HeaderTabScrollContainer(
                    selectedScrollId: store.selectedWorkspaceId,
                    shrinkToFitContent: titleBarDragEnabled
                ) {
                    HeaderStageSpotlightTrack(
                        selectedId: store.selectedWorkspaceId,
                        trailingPadding: titleBarDragEnabled ? 6 : 24
                    ) {
                        HStack(spacing: 4) {
                            ForEach(uniqueWorkspaces) { workspace in
                                workspaceTab(workspace)
                                    .headerStageTabAnchor(id: workspace.id)
                                    .id(workspace.id)
                            }
                        }
                    }
                    .background {
                        if titleBarDragEnabled {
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
                    }
                }
            }
            if store.hasClearableCompletedWorkspaces {
                if titleBarDragEnabled {
                    Spacer(minLength: 16)
                }
                ClearCompletedWorkspacesButton(
                    count: store.clearableCompletedWorkspaceCount,
                    action: {
                        store.clearCompletedWorkspaces()
                    }
                )
            }
        }
    }

    /// 与 `PulseStore.displayWorkspaces` 保持同一去重顺序，确保鼠标点击与 `Tab` 键循环顺序完全一致。
    private var uniqueWorkspaces: [WorkspaceSummary] {
        store.displayWorkspaces
    }

    static func workspaceTabIndicatorStyle(for workspace: WorkspaceSummary) -> WorkspaceTabIndicatorStyle {
        let isWorkspaceRunning = workspace.isBusy && workspace.waves.contains(where: \.isRunning)
        let running = isWorkspaceRunning ? workspace.liveWorkerCount : 0
        let isRed = workspace.hasVisibleRedAlert
        let isWaiting = workspace.hasWaitingUser
        let isWatching = workspace.hasVisibleAmberAlert

        if isRed {
            return WorkspaceTabIndicatorStyle(
                tone: .alert,
                dotColor: PulsePalette.coral,
                accentTint: PulsePalette.coral,
                dotGlowing: true,
                badgeColor: PulsePalette.coral,
                statusText: running > 1 ? "有告警需处理（\(running) 个 AI 并行运行中）" : "有告警或冲突需处理"
            )
        }
        if isWaiting {
            return WorkspaceTabIndicatorStyle(
                tone: .waitingUser,
                dotColor: PulsePalette.amber,
                accentTint: PulsePalette.amber,
                dotGlowing: true,
                badgeColor: PulsePalette.sky,
                statusText: "等待你的确认"
            )
        }
        if isWatching {
            return WorkspaceTabIndicatorStyle(
                tone: .watch,
                dotColor: PulsePalette.warn,
                accentTint: PulsePalette.warn,
                dotGlowing: true,
                badgeColor: PulsePalette.sky,
                statusText: running > 1 ? "有运行提示（\(running) 个 AI 并行运行中）" : "有运行提示"
            )
        }
        if isWorkspaceRunning {
            return WorkspaceTabIndicatorStyle(
                tone: .running,
                dotColor: PulsePalette.emerald,
                accentTint: nil,
                dotGlowing: true,
                badgeColor: PulsePalette.sky,
                statusText: running > 1 ? "\(running) 个 AI 并行运行中" : "AI 任务运行中"
            )
        }
        return WorkspaceTabIndicatorStyle(
            tone: .settled,
            dotColor: Color.white.opacity(0.28),
            accentTint: nil,
            dotGlowing: false,
            badgeColor: PulsePalette.sky,
            statusText: "已结束"
        )
    }

    static func sessionTabIndicatorStyle(for session: LiveSessionSnapshot) -> WorkspaceTabIndicatorStyle {
        if session.projection.health == .alert {
            return WorkspaceTabIndicatorStyle(
                tone: .alert,
                dotColor: PulsePalette.coral,
                accentTint: PulsePalette.coral,
                dotGlowing: true,
                badgeColor: PulsePalette.metaText,
                statusText: "有告警或冲突需处理"
            )
        }
        if session.liveState == .waitingUser {
            return WorkspaceTabIndicatorStyle(
                tone: .waitingUser,
                dotColor: PulsePalette.amber,
                accentTint: PulsePalette.amber,
                dotGlowing: true,
                badgeColor: PulsePalette.metaText,
                statusText: "等待你的确认"
            )
        }
        if session.projection.health == .watch {
            return WorkspaceTabIndicatorStyle(
                tone: .watch,
                dotColor: PulsePalette.warn,
                accentTint: PulsePalette.warn,
                dotGlowing: true,
                badgeColor: PulsePalette.metaText,
                statusText: "有运行提示"
            )
        }
        if session.liveState.isBusy {
            return WorkspaceTabIndicatorStyle(
                tone: .running,
                dotColor: PulsePalette.emerald,
                accentTint: nil,
                dotGlowing: true,
                badgeColor: PulsePalette.metaText,
                statusText: "AI 任务运行中"
            )
        }
        return WorkspaceTabIndicatorStyle(
            tone: .settled,
            dotColor: Color.white.opacity(0.28),
            accentTint: nil,
            dotGlowing: false,
            badgeColor: PulsePalette.metaText,
            statusText: "已结束"
        )
    }

    private func workspaceTab(_ workspace: WorkspaceSummary) -> some View {
        let isSelected = workspace.id == store.selectedWorkspaceId
        let isPinned = store.isWorkspacePinned(workspace.id)
        let style = Self.workspaceTabIndicatorStyle(for: workspace)
        let pinHelpSuffix = isPinned ? " · 已固定" : ""
        return HeaderTabChip(
            title: workspace.projectName,
            dotColor: style.dotColor,
            dotSize: 5,
            dotGlowing: style.dotGlowing,
            badgeText: nil,
            badgeColor: style.badgeColor,
            isSelected: isSelected,
            isPinned: isPinned,
            accentTint: style.accentTint,
            helpText: "\(workspace.projectName) · \(style.statusText)\(pinHelpSuffix)\n\(abbreviateHome(workspace.cwd))",
            action: {
                store.selectWorkspace(workspace.id)
            },
            onTogglePin: {
                store.toggleWorkspacePin(workspace.id)
            }
        )
    }

    // MARK: - 旧版会话胶囊切换（无 workspaces 时回落）

    @ViewBuilder
    private var sessionSwitcher: some View {
        let visibleSessions = Array(store.topLevelSessions.prefix(6))
        if visibleSessions.count > 1 {
            HeaderTabScrollContainer(
                selectedScrollId: store.selectedSessionId,
                shrinkToFitContent: titleBarDragEnabled
            ) {
                HeaderStageSpotlightTrack(
                    selectedId: store.selectedSessionId,
                    trailingPadding: titleBarDragEnabled ? 6 : 24
                ) {
                    HStack(spacing: 4) {
                        ForEach(visibleSessions) { session in
                            sessionPill(session)
                                .headerStageTabAnchor(id: session.sessionId)
                                .id(session.sessionId)
                        }
                    }
                }
                .background {
                    if titleBarDragEnabled {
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
                }
            }
        } else {
            Spacer(minLength: 0)
        }
    }

    private func pillTitle(for session: LiveSessionSnapshot) -> String {
        let sameNameCount = store.topLevelSessions.filter { $0.projectName == session.projectName }.count
        let base = session.projectName
        guard sameNameCount > 1 else { return base }

        // 1) 最新一轮的 AI 叙事阶段标题（最贴近人话，取前 8 字）
        if let stageTitle = latestStageTitle(for: session) {
            return "\(base) · \(stageTitle)"
        }
        // 2) 用户指令里的有效内容（跳过英文模板前缀，优先 Task: 之后的正文）
        if let snippet = promptSnippet(session.projection.currentTurnPrompt) {
            return "\(base) · \(snippet)"
        }
        // 3) 实在分不出来，用会话 id 后缀
        return "\(base) #\(String(session.sessionId.suffix(4)))"
    }

    /// 最近一轮被内核校验接受的叙事标题（跳过校验被拒的幻觉批注）。
    private func latestStageTitle(for session: LiveSessionSnapshot) -> String? {
        for turn in session.projection.turns.reversed() {
            let title = session.projection.annotation(forTurn: turn)?.stageTitle?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if let title, !title.isEmpty {
                return clippedSnippet(title)
            }
        }
        for annotation in session.projection.annotations.reversed() where annotation.isAcceptedOrOffline {
            let title = annotation.stageTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let title, !title.isEmpty {
                return clippedSnippet(title)
            }
        }
        return nil
    }

    /// 从用户指令里抽一段可读的片段：
    /// 跳过 “You are a focused implementation worker…” 这类英文模板前缀，
    /// 优先取 `Task:` 之后的正文，否则取开头前 8 字。
    private func promptSnippet(_ raw: String) -> String? {
        let normalized = raw
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return nil }

        if let range = normalized.range(of: "Task:", options: [.caseInsensitive]) {
            let tail = normalized[range.upperBound...]
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !tail.isEmpty { return clippedSnippet(String(tail)) }
        }

        let lowered = normalized.lowercased()
        let templatePrefixes = [
            "you are a", "you are an", "you're a", "your task is",
            "as an ai", "please act as", "# instructions", "instructions:",
        ]
        if templatePrefixes.contains(where: { lowered.hasPrefix($0) }) {
            // 纯模板正文里没提到任何可读指令：宁可回落 #后缀，也不把模板当标题。
            return nil
        }
        return clippedSnippet(normalized)
    }

    /// 取前 8 个字，去掉残留的标点 / 空白。
    private func clippedSnippet(_ text: String) -> String {
        let cleaned = text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        return String(cleaned.prefix(8))
    }

    private func sessionPill(_ session: LiveSessionSnapshot) -> some View {
        let isSelected = session.sessionId == store.selectedSessionId
        let childCount = store.childSessions(of: session.sessionId).count
        let style = Self.sessionTabIndicatorStyle(for: session)
        let title = pillTitle(for: session)
        let prettyPath = abbreviateHome(session.cwd)

        return HeaderTabChip(
            title: title,
            dotColor: style.dotColor,
            dotSize: 5,
            dotGlowing: style.dotGlowing,
            badgeText: childCount > 0 ? "+\(childCount)" : nil,
            badgeColor: style.badgeColor,
            isSelected: isSelected,
            isPinned: false,
            accentTint: style.accentTint,
            helpText: "\(title) · \(style.statusText)\n\(prettyPath)",
            action: {
                store.selectSession(session.sessionId)
            },
            onTogglePin: nil
        )
    }
}

// MARK: - 自适应双侧柔边渐变滚动容器

private struct HeaderTabScrollBounds: Equatable {
    let minX: CGFloat
    let maxX: CGFloat
}

private struct HeaderTabScrollBoundsKey: PreferenceKey {
    static let defaultValue: HeaderTabScrollBounds? = nil
    static func reduce(value: inout HeaderTabScrollBounds?, nextValue: () -> HeaderTabScrollBounds?) {
        if let next = nextValue() {
            value = next
        }
    }
}

private struct HeaderTabNaturalWidthKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

/// 顶栏横向 Tab 容器：在 macOS 15+ 使用原生 `.onScrollGeometryChange` 逐帧追踪滚动偏移（macOS 14 走 PreferenceKey 兜底），
/// 溢出侧按需平滑拉出 36pt 纯黑四阶柔边渐隐（零 `.mask` / `.compositingGroup`），点击边缘 Tab 自动居中滚入。
private struct HeaderTabScrollContainer<Content: View>: View {
    let selectedScrollId: String?
    var shrinkToFitContent: Bool = false
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showLeadingFade = false
    @State private var showTrailingFade = false
    @State private var naturalWidth: CGFloat = 0

    private let coordinateSpaceName = "vigilHeaderTabScroll"
    private let fadeWidth: CGFloat = 28
    private let barHeight: CGFloat = 28

    var body: some View {
        GeometryReader { proxy in
            let availableWidth = proxy.size.width
            let effectiveWidth = (shrinkToFitContent && naturalWidth > 0)
                ? min(availableWidth, ceil(naturalWidth))
                : availableWidth
            ScrollViewReader { scrollProxy in
                scrollBody(viewportWidth: effectiveWidth)
                    .onChange(of: selectedScrollId) { _, nextId in
                        guard let nextId, !nextId.isEmpty else { return }
                        if reduceMotion {
                            scrollProxy.scrollTo(nextId, anchor: .center)
                        } else {
                            withAnimation(NotchMotion.contentResize) {
                                scrollProxy.scrollTo(nextId, anchor: .center)
                            }
                        }
                    }
                    .overlay(alignment: .leading) {
                        LinearGradient(
                            stops: [
                                .init(color: PulsePalette.island, location: 0.0),
                                .init(color: PulsePalette.island.opacity(0.95), location: 0.28),
                                .init(color: PulsePalette.island.opacity(0.58), location: 0.64),
                                .init(color: PulsePalette.island.opacity(0.0), location: 1.0),
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .frame(width: fadeWidth)
                        .opacity(showLeadingFade ? 1 : 0)
                        .animation(reduceMotion ? nil : NotchMotion.hover, value: showLeadingFade)
                        .allowsHitTesting(false)
                    }
                    .overlay(alignment: .trailing) {
                        LinearGradient(
                            stops: [
                                .init(color: PulsePalette.island.opacity(0.0), location: 0.0),
                                .init(color: PulsePalette.island.opacity(0.58), location: 0.36),
                                .init(color: PulsePalette.island.opacity(0.95), location: 0.72),
                                .init(color: PulsePalette.island, location: 1.0),
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .frame(width: fadeWidth)
                        .opacity(showTrailingFade ? 1 : 0)
                        .animation(reduceMotion ? nil : NotchMotion.hover, value: showTrailingFade)
                        .allowsHitTesting(false)
                    }
            }
        }
        .frame(
            maxWidth: (shrinkToFitContent && naturalWidth > 0) ? ceil(naturalWidth) : .infinity,
            alignment: .leading
        )
        .frame(height: barHeight)
        .onPreferenceChange(HeaderTabNaturalWidthKey.self) { width in
            guard shrinkToFitContent else { return }
            if abs(width - naturalWidth) > 0.5 {
                naturalWidth = width
            }
        }
    }

    @ViewBuilder
    private var measuredContent: some View {
        if shrinkToFitContent {
            content()
                .background(
                    GeometryReader { contentGeo in
                        Color.clear.preference(
                            key: HeaderTabNaturalWidthKey.self,
                            value: contentGeo.size.width
                        )
                    }
                )
        } else {
            content()
        }
    }

    @ViewBuilder
    private func scrollBody(viewportWidth: CGFloat) -> some View {
        if #available(macOS 15.0, *) {
            ScrollView(.horizontal, showsIndicators: false) {
                if shrinkToFitContent {
                    measuredContent
                } else {
                    content()
                        .frame(minWidth: viewportWidth, alignment: .leading)
                }
            }
            .frame(width: viewportWidth, height: barHeight)
            .onScrollGeometryChange(for: HeaderTabScrollOverflow.self) { geo in
                let offsetX = geo.contentOffset.x + geo.contentInsets.leading
                let maxOffset = max(0, geo.contentSize.width - geo.containerSize.width)
                return HeaderTabScrollOverflow(
                    leading: offsetX > 1.5,
                    trailing: maxOffset > 2.0 && (maxOffset - offsetX) > 1.5
                )
            } action: { _, next in
                if next.leading != showLeadingFade {
                    showLeadingFade = next.leading
                }
                if next.trailing != showTrailingFade {
                    showTrailingFade = next.trailing
                }
            }
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                if shrinkToFitContent {
                    measuredContent
                        .background(
                            GeometryReader { contentGeo in
                                let frame = contentGeo.frame(in: .named(coordinateSpaceName))
                                Color.clear.preference(
                                    key: HeaderTabScrollBoundsKey.self,
                                    value: HeaderTabScrollBounds(minX: frame.minX, maxX: frame.maxX)
                                )
                            }
                        )
                } else {
                    content()
                        .background(
                            GeometryReader { contentGeo in
                                let frame = contentGeo.frame(in: .named(coordinateSpaceName))
                                Color.clear.preference(
                                    key: HeaderTabScrollBoundsKey.self,
                                    value: HeaderTabScrollBounds(minX: frame.minX, maxX: frame.maxX)
                                )
                            }
                        )
                        .frame(minWidth: viewportWidth, alignment: .leading)
                }
            }
            .coordinateSpace(name: coordinateSpaceName)
            .frame(width: viewportWidth, height: barHeight)
            .onPreferenceChange(HeaderTabScrollBoundsKey.self) { bounds in
                guard let bounds, viewportWidth > 0 else { return }
                let leadingOverflow = bounds.minX < -2.0
                let trailingOverflow = bounds.maxX > viewportWidth + 2.0
                if leadingOverflow != showLeadingFade {
                    showLeadingFade = leadingOverflow
                }
                if trailingOverflow != showTrailingFade {
                    showTrailingFade = trailingOverflow
                }
            }
        }
    }
}

private struct HeaderTabScrollOverflow: Equatable {
    let leading: Bool
    let trailing: Bool
}

// MARK: - 纯平哑光滑动选中轨（Linear / Raycast 原生暗色质感：零渐变 / 零高光 / 零亮边 / 零 blur）

private struct HeaderStageTabFramesKey: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, latest in latest })
    }
}

private enum HeaderStageTrackSpace {
    static let name = "vigilHeaderStageSpotlightTrack"
}

private extension View {
    func headerStageTabAnchor(id: String) -> some View {
        background(
            GeometryReader { geo in
                Color.clear.preference(
                    key: HeaderStageTabFramesKey.self,
                    value: [id: geo.frame(in: .named(HeaderStageTrackSpace.name))]
                )
            }
        )
    }
}

/// 顶栏同材暗曜石微边滑块画布（`Animatable` 驱动 120Hz 干脆平移，静止时 0 CPU）：
/// - 与下方 `WaveCard`（`0.042` 底 + `0.085` 描边）同源深曜石材质：`white 0.065` 深底 + 均匀 `1pt white 0.11` 细描边；
/// - 零高光、零渐变、零光晕，`height: 24pt / cornerRadius: 7pt`，消除“亮灰砖”出戏感。
internal struct StageSpotlightCanvas: View, Animatable {
    var lampX: CGFloat
    var floorX: CGFloat
    var floorWidth: CGFloat
    var sweepPulse: Double

    var animatableData: AnimatablePair<
        AnimatablePair<CGFloat, CGFloat>,
        AnimatablePair<CGFloat, Double>
    > {
        get {
            AnimatablePair(
                AnimatablePair(lampX, floorX),
                AnimatablePair(floorWidth, sweepPulse)
            )
        }
        set {
            lampX = newValue.first.first
            floorX = newValue.first.second
            floorWidth = newValue.second.first
            sweepPulse = newValue.second.second
        }
    }

    var body: some View {
        Canvas(opaque: false, colorMode: .nonLinear, rendersAsynchronously: false) { context, size in
            let width = max(1, size.width)
            let height = max(26, size.height)
            let pillHeight: CGFloat = 26
            let pillRadius: CGFloat = 13
            let pillWidth = min(width, max(32, floorWidth))

            let rawX = floorX - pillWidth * 0.5
            let pillMinX = max(0.0, min(width - pillWidth, rawX))
            let pillMinY = (height - pillHeight) * 0.5
            let pillRect = CGRect(x: pillMinX, y: pillMinY, width: pillWidth, height: pillHeight)
            let pillPath = Path(roundedRect: pillRect, cornerRadius: pillRadius, style: .continuous)

            context.fill(pillPath, with: .color(PulsePalette.matteTabActive))
        }
    }
}

private struct HeaderStageSpotlightTrack<Content: View>: View {
    let selectedId: String?
    var trailingPadding: CGFloat = 24
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var tabFrames: [String: CGRect] = [:]
    @State private var lampX: CGFloat = 0
    @State private var floorX: CGFloat = 0
    @State private var floorWidth: CGFloat = 0
    @State private var hasPositioned = false
    @State private var lastAnimatedSelectedId: String? = nil

    var body: some View {
        content()
            .padding(.leading, 0)
            .padding(.trailing, trailingPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .coordinateSpace(name: HeaderStageTrackSpace.name)
            .background {
                if hasPositioned && floorWidth > 0 {
                    StageSpotlightCanvas(
                        lampX: lampX,
                        floorX: floorX,
                        floorWidth: floorWidth,
                        sweepPulse: 0.0
                    )
                    .allowsHitTesting(false)
                }
            }
            .onPreferenceChange(HeaderStageTabFramesKey.self) { nextFrames in
                tabFrames = nextFrames
                let selectionChanged = selectedId != lastAnimatedSelectedId
                syncIndicator(animated: hasPositioned && selectionChanged)
            }
            .onChange(of: selectedId) { _, nextSelectedId in
                if nextSelectedId == nil {
                    lastAnimatedSelectedId = nil
                }
                syncIndicator(animated: true)
            }
    }

    private func syncIndicator(animated: Bool) {
        guard let selectedId, let rect = tabFrames[selectedId], rect.width > 1 else {
            return
        }
        let targetX = rect.midX
        let targetW = rect.width

        if !hasPositioned || !animated || reduceMotion {
            var snapTx = Transaction()
            snapTx.disablesAnimations = true
            withTransaction(snapTx) {
                lampX = targetX
                floorX = targetX
                floorWidth = targetW
                hasPositioned = true
            }
            lastAnimatedSelectedId = selectedId
            return
        }

        lastAnimatedSelectedId = selectedId
        // 单弹簧近临界阻尼滑移：干脆到位、零过冲、零闪烁
        withAnimation(NotchMotion.stateChange) {
            lampX = targetX
            floorX = targetX
            floorWidth = targetW
        }
    }
}

// MARK: - 纯平哑光 Tab 标签（零字宽抖动 + 光学等径状态点 + 静谧悬停）

private struct HeaderTabChip: View {
    let title: String
    let dotColor: Color
    let dotSize: CGFloat
    let dotGlowing: Bool
    let badgeText: String?
    let badgeColor: Color
    let isSelected: Bool
    let isPinned: Bool
    let accentTint: Color?
    let helpText: String
    let action: () -> Void
    let onTogglePin: (() -> Void)?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false
    @State private var isPinHovered = false

    var body: some View {
        HStack(spacing: 4) {
            Button(action: action) {
                HStack(spacing: 6) {
                    tabStatusDot

                    // 隐藏 medium 撑宽，保证选中/未选中切换时整排 0px 抖动
                    ZStack(alignment: .leading) {
                        Text(title)
                            .font(NotchTypography.tabPillSelected)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .hidden()
                            .accessibilityHidden(true)

                        Text(title)
                            .font(isSelected ? NotchTypography.tabPillSelected : NotchTypography.tabPillIdle)
                            .foregroundStyle(textColor)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    if let badgeText {
                        let resolvedBadgeColor = badgeColor == PulsePalette.coral
                            ? PulsePalette.coral
                            : PulsePalette.secondaryText
                        Text(badgeText)
                            .font(NotchTypography.microBadge)
                            .monospacedDigit()
                            .foregroundStyle(resolvedBadgeColor.opacity(isSelected ? 1.0 : 0.78))
                            .fixedSize()
                    }
                }
                .frame(height: 26, alignment: .center)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help(helpText)

            if let onTogglePin, isPinned || isSelected {
                Button(action: onTogglePin) {
                    Image(systemName: isPinned ? "pin.fill" : "pin")
                        .font(.system(size: 8.5, weight: .semibold))
                        .rotationEffect(.degrees(30))
                        .foregroundStyle(pinColor)
                        .frame(width: 14, height: 18, alignment: .center)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    isPinHovered = hovering
                }
                .animation(reduceMotion ? nil : NotchMotion.hover, value: isPinHovered)
                .help(isPinned ? "已固定 · 点击取消固定" : "固定标签（不会被清理或自动隐藏）")
                .accessibilityLabel(isPinned ? "取消固定标签" : "固定标签")
            }
        }
        .padding(.leading, 6)
        .padding(.trailing, 9)
        .frame(height: 26, alignment: .center)
        .background {
            if !isSelected {
                Capsule(style: .continuous)
                    .fill(isHovered ? Color.white.opacity(0.05) : Color.clear)
            }
        }
        .frame(height: 28, alignment: .center)
        .contentShape(Capsule(style: .continuous))
        .onHover { hovering in
            isHovered = hovering
        }
        .contextMenu {
            if let onTogglePin {
                Button(isPinned ? "取消固定" : "固定此标签") {
                    onTogglePin()
                }
            }
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .animation(reduceMotion ? nil : NotchMotion.stateChange, value: isSelected)
        .animation(reduceMotion ? nil : NotchMotion.stateChange, value: isPinned)
    }

    private var pinColor: Color {
        isPinHovered ? Color.white.opacity(0.76) : Color.white.opacity(0.30)
    }

    /// 光学等径 5pt 纯平圆点（Scheme A：移除光晕环，保持利落 OLED 质感；去掉多余 6pt 外框以与胶囊左缘形成 6pt-●-6pt 光学对称）。
    private var tabStatusDot: some View {
        Circle()
            .fill(dotColor)
            .frame(width: 5, height: 5)
            .opacity(isSelected || dotGlowing || isHovered ? 1.0 : 0.85)
    }

    private var textColor: Color {
        if isSelected {
            return PulsePalette.primaryText
        }
        return isHovered ? Color(agentPulseHex: 0xCFD4DE) : PulsePalette.metaText
    }
}

struct HeaderCollapseIconButton: View {
    let systemName: String
    let help: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.metaText)
                .frame(width: 26, height: 26)
                .background(
                    Circle()
                        .fill(isHovered ? Color.white.opacity(0.075) : Color.clear)
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .help(help)
    }
}

private struct DistillCandidateBadgeButton: View {
    let count: Int
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    private var badgeText: String {
        count > 99 ? "99+" : "\(count)"
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Circle()
                    .fill(PulsePalette.sky)
                    .frame(width: 5, height: 5)
                Text(badgeText)
                    .font(NotchTypography.microBadge)
                    .monospacedDigit()
                    .lineLimit(1)
            }
            .foregroundStyle(isHovered ? PulsePalette.sky : PulsePalette.sky.opacity(0.88))
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(PulsePalette.sky.opacity(isHovered ? 0.16 : 0.10))
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .help("有 \(count) 条高置信沉淀规则待审阅，点击前往查看")
        .accessibilityLabel("有 \(count) 条高置信沉淀规则待审阅，点击前往查看")
    }
}

private struct ClearCompletedWorkspacesButton: View {
    let count: Int
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button {
            if reduceMotion {
                action()
            } else {
                withAnimation(NotchMotion.stateChange) {
                    action()
                }
            }
        } label: {
            Text("清已结束")
                .font(NotchTypography.rowSecondary)
                .lineLimit(1)
                .foregroundStyle(isHovered ? PulsePalette.primaryText : Color.white.opacity(0.48))
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isHovered ? PulsePalette.silkSubFillHover : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .help("清空已结束的任务记录（不影响本地代码文件）")
        .accessibilityLabel("清空已结束的任务记录（\(count) 个）")
    }
}
