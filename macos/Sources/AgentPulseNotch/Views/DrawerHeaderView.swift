import SwiftUI
import Foundation

// ============================================================================
// DrawerHeaderView — 展开抽屉顶栏：项目 Tab + 控制按钮
//
// macOS 26 避坑：不使用 `.compositingGroup()` 与 `.blur(...)`；
// 内部 Logo 一律保持静止（isProcessing: false）。
// ============================================================================

struct DrawerHeaderView: View {
    let store: PulseStore
    let onCollapse: () -> Void

    private var zoneDivider: some View {
        Rectangle()
            .fill(Color.white.opacity(0.10))
            .frame(width: 1, height: 12)
    }

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            // 左中区（项目 / 作用域上下文导航）：纯平哑光原生滑块（零高光、零渐变、零光晕）
            topSwitcher
                .padding(.trailing, 8)

            zoneDivider
                .padding(.trailing, 8)

            // 右区（高置信沉淀角标 + 收起控制，全栏严格垂直居中）
            HStack(spacing: 4) {
                if store.unreadDistillCandidateCount > 0 {
                    DistillCandidateBadgeButton(count: store.unreadDistillCandidateCount) {
                        openExperienceDistillSettings()
                    }
                }
                HeaderCollapseIconButton(systemName: "chevron.up", help: "收起", action: onCollapse)
            }
            .fixedSize()
        }
        .frame(height: 28, alignment: .center)
        .padding(.horizontal, NotchShape.expandedEarWidth + 10)
    }

    private func openExperienceDistillSettings() {
        store.requestOpenAutoCaptureFeed()
        onCollapse()
        if NSApp?.delegate is AppDelegate {
            NotificationCenter.default.post(name: .vigilOpenExperienceWorkshop, object: nil)
        } else {
            SettingsNavigationModel.requestPendingWorkshopSubtab(.experience)
            SettingsWindowController.open(tab: .assets, store: store)
        }
    }

    /// 顶部切换栏的数据源：优先项目 Tab，旧版 daemon 回落会话胶囊。
    @ViewBuilder
    private var topSwitcher: some View {
        if store.workspaces.isEmpty {
            sessionSwitcher
        } else {
            workspaceSwitcher
        }
    }

    // MARK: - 项目工作区 Tab（同名项目永不重复）

    private var workspaceSwitcher: some View {
        HStack(alignment: .center, spacing: 8) {
            HeaderTabScrollContainer(selectedScrollId: store.selectedWorkspaceId) {
                HeaderStageSpotlightTrack(selectedId: store.selectedWorkspaceId) {
                    HStack(spacing: 4) {
                        ForEach(uniqueWorkspaces) { workspace in
                            workspaceTab(workspace)
                                .headerStageTabAnchor(id: workspace.id)
                                .id(workspace.id)
                        }
                    }
                }
            }
            if store.hasClearableCompletedWorkspaces {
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

    private func workspaceTab(_ workspace: WorkspaceSummary) -> some View {
        let isSelected = workspace.id == store.selectedWorkspaceId
        let isWorkspaceRunning = workspace.isBusy && workspace.waves.contains(where: \.isRunning)
        let running = isWorkspaceRunning ? workspace.liveWorkerCount : 0
        let isRed = workspace.hasVisibleRedAlert
        let isWaiting = workspace.hasWaitingUser
        let dotColor: Color = if isRed {
            PulsePalette.coral
        } else if isWaiting {
            PulsePalette.amber
        } else if isWorkspaceRunning {
            PulsePalette.emerald
        } else {
            Color.white.opacity(0.28)
        }
        let accentTint: Color? = if isRed {
            PulsePalette.coral
        } else if isWaiting {
            PulsePalette.amber
        } else {
            nil
        }
        let statusText: String = if isRed {
            running > 1 ? "有告警需处理（\(running) 个 AI 并行运行中）" : "有告警或冲突需处理"
        } else if isWaiting {
            "等待你的确认"
        } else if isWorkspaceRunning {
            running > 1 ? "\(running) 个 AI 并行运行中" : "AI 任务运行中"
        } else {
            "已结束"
        }
        return HeaderTabChip(
            title: workspace.projectName,
            dotColor: dotColor,
            dotSize: 5,
            dotGlowing: isWorkspaceRunning || isRed || isWaiting,
            badgeText: running > 1 ? "×\(running)" : nil,
            badgeColor: isRed ? PulsePalette.coral : PulsePalette.sky,
            isSelected: isSelected,
            accentTint: accentTint,
            helpText: "\(workspace.projectName) · \(statusText)\n\(abbreviateHome(workspace.cwd))",
            action: {
                store.selectWorkspace(workspace.id)
            }
        )
    }

    // MARK: - 旧版会话胶囊切换（无 workspaces 时回落）

    @ViewBuilder
    private var sessionSwitcher: some View {
        let visibleSessions = Array(store.topLevelSessions.prefix(6))
        if visibleSessions.count > 1 {
            HeaderTabScrollContainer(selectedScrollId: store.selectedSessionId) {
                HeaderStageSpotlightTrack(selectedId: store.selectedSessionId) {
                    HStack(spacing: 4) {
                        ForEach(visibleSessions) { session in
                            sessionPill(session)
                                .headerStageTabAnchor(id: session.sessionId)
                                .id(session.sessionId)
                        }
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
        let tint = healthColor(session.projection.health)
        let title = pillTitle(for: session)
        let prettyPath = abbreviateHome(session.cwd)

        return HeaderTabChip(
            title: title,
            dotColor: tint,
            dotSize: 5,
            dotGlowing: false,
            badgeText: childCount > 0 ? "+\(childCount)" : nil,
            badgeColor: PulsePalette.metaText,
            isSelected: isSelected,
            accentTint: session.projection.health == .alert ? PulsePalette.coral : nil,
            helpText: "\(title)\n\(prettyPath)",
            action: {
                store.selectSession(session.sessionId)
            }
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

/// 顶栏横向 Tab 容器：在 macOS 15+ 使用原生 `.onScrollGeometryChange` 逐帧追踪滚动偏移（macOS 14 走 PreferenceKey 兜底），
/// 溢出侧按需平滑拉出 36pt 纯黑四阶柔边渐隐（零 `.mask` / `.compositingGroup`），点击边缘 Tab 自动居中滚入。
private struct HeaderTabScrollContainer<Content: View>: View {
    let selectedScrollId: String?
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showLeadingFade = false
    @State private var showTrailingFade = false

    private let coordinateSpaceName = "vigilHeaderTabScroll"
    private let fadeWidth: CGFloat = 28
    private let barHeight: CGFloat = 28

    var body: some View {
        GeometryReader { proxy in
            let viewportWidth = proxy.size.width
            ScrollViewReader { scrollProxy in
                scrollBody(viewportWidth: viewportWidth)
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
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: barHeight)
    }

    @ViewBuilder
    private func scrollBody(viewportWidth: CGFloat) -> some View {
        if #available(macOS 15.0, *) {
            ScrollView(.horizontal, showsIndicators: false) {
                content()
                    .frame(minWidth: viewportWidth, alignment: .leading)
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

    private static let obsidianActiveFill = Color.white.opacity(0.065)
    private static let obsidianActiveBorder = Color.white.opacity(0.11)

    var body: some View {
        Canvas(opaque: false, colorMode: .nonLinear, rendersAsynchronously: false) { context, size in
            let width = max(1, size.width)
            let height = max(24, size.height)
            let pillHeight: CGFloat = 24
            let pillRadius: CGFloat = 7
            let pillWidth = min(width, max(32, floorWidth))

            let rawX = floorX - pillWidth * 0.5
            let pillMinX = max(0.0, min(width - pillWidth, rawX))
            let pillMinY = (height - pillHeight) * 0.5
            let pillRect = CGRect(x: pillMinX, y: pillMinY, width: pillWidth, height: pillHeight)
            let pillPath = Path(roundedRect: pillRect, cornerRadius: pillRadius, style: .continuous)

            context.fill(pillPath, with: .color(Self.obsidianActiveFill))

            let strokeRect = pillRect.insetBy(dx: 0.5, dy: 0.5)
            let strokePath = Path(
                roundedRect: strokeRect,
                cornerRadius: max(1, pillRadius - 0.5),
                style: .continuous
            )
            context.stroke(strokePath, with: .color(Self.obsidianActiveBorder), lineWidth: 1.0)
        }
    }
}

private struct HeaderStageSpotlightTrack<Content: View>: View {
    let selectedId: String?
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var tabFrames: [String: CGRect] = [:]
    @State private var lampX: CGFloat = 0
    @State private var floorX: CGFloat = 0
    @State private var floorWidth: CGFloat = 0
    @State private var hasPositioned = false

    var body: some View {
        content()
            .padding(.leading, 0)
            .padding(.trailing, 24)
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
                syncIndicator(animated: hasPositioned)
            }
            .onChange(of: selectedId) { _, _ in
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
            lampX = targetX
            floorX = targetX
            floorWidth = targetW
            hasPositioned = true
            return
        }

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
    let accentTint: Color?
    let helpText: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                tabStatusDot

                // 隐藏 semibold 撑宽，保证选中/未选中切换字重时整排 0px 抖动
                ZStack(alignment: .leading) {
                    Text(title)
                        .font(NotchTypography.tabSelected)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .hidden()
                        .accessibilityHidden(true)

                    Text(title)
                        .font(isSelected ? NotchTypography.tabSelected : NotchTypography.tabIdle)
                        .foregroundStyle(textColor)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }

                if let badgeText {
                    Text(badgeText)
                        .font(NotchTypography.microBadge)
                        .monospacedDigit()
                        .foregroundStyle(badgeColor.opacity(isSelected ? 1.0 : 0.78))
                        .fixedSize()
                }
            }
            .padding(.horizontal, 9)
            .frame(height: 24, alignment: .center)
            .background {
                if !isSelected {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.04 : 0.0))
                }
            }
            .frame(height: 28, alignment: .center)
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .animation(reduceMotion ? nil : NotchMotion.stateChange, value: isSelected)
        .help(helpText)
    }

    /// 光学等径状态点（固定 6×6 占位盒，核心 5pt；运行态仅极克制微环，绝不糊成发光球）。
    private var tabStatusDot: some View {
        let core = max(4.5, dotSize)
        return ZStack {
            if dotGlowing {
                Circle()
                    .fill(dotColor.opacity(0.20))
                    .frame(width: core + 2.0, height: core + 2.0)
            }
            Circle()
                .fill(dotColor)
                .frame(width: core, height: core)
        }
        .frame(width: 7, height: 7)
        .opacity(isSelected || dotGlowing || isHovered ? 1.0 : 0.85)
    }

    private var textColor: Color {
        if isSelected {
            return PulsePalette.primaryText
        }
        return isHovered ? Color.white.opacity(0.80) : Color.white.opacity(0.48)
    }
}

private struct HeaderCollapseIconButton: View {
    let systemName: String
    let help: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(isHovered ? PulsePalette.primaryText : Color.white.opacity(0.52))
                .frame(width: 24, height: 24)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.08 : 0.0))
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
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
            HStack(spacing: 4) {
                Image(systemName: "square.stack.3d.up")
                    .font(.system(size: 9, weight: .semibold))
                Text(badgeText)
                    .font(NotchTypography.microBadge)
                    .monospacedDigit()
                    .lineLimit(1)
            }
            .foregroundStyle(isHovered ? PulsePalette.sky : PulsePalette.sky.opacity(0.88))
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(PulsePalette.sky.opacity(isHovered ? 0.16 : 0.10))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(PulsePalette.sky.opacity(isHovered ? 0.24 : 0.14), lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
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
            HStack(spacing: 4) {
                Image(systemName: "eraser")
                    .font(.system(size: 10, weight: .medium))
                Text("清已结束")
                    .font(NotchTypography.rowSecondary)
                    .lineLimit(1)
            }
            .foregroundStyle(isHovered ? PulsePalette.primaryText : Color.white.opacity(0.48))
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.08 : 0.0))
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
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
