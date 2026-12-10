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

    /// 工作区的主控品牌：进行中的编排波次优先，其次任意编排波次（旧版 daemon 不发该字段时为 nil）。
    private func orchestratorBrand(of workspace: WorkspaceSummary) -> String? {
        if let running = workspace.waves.first(where: \.isRunning)?.orchestratorAgentType,
           !running.isEmpty {
            return running
        }
        if let orchestrated = workspace.waves.first(where: \.isOrchestrated)?.orchestratorAgentType,
           !orchestrated.isEmpty {
            return orchestrated
        }
        return nil
    }

    private var zoneDivider: some View {
        Rectangle()
            .fill(Color.white.opacity(0.10))
            .frame(width: 1, height: 12)
    }

    var body: some View {
        HStack(spacing: 0) {
            // 左中区（项目 / 作用域上下文导航）：无框空气感排布，选中光带贴底呼应 Hairline
            topSwitcher
                .padding(.trailing, 8)

            zoneDivider
                .padding(.trailing, 8)
                .padding(.bottom, 5)

            // 右区（收起控制）
            HStack(spacing: 6) {
                HeaderCollapseIconButton(systemName: "chevron.up", help: "收起", action: onCollapse)
            }
            .fixedSize()
            .padding(.bottom, 5)
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 0)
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
        HStack(spacing: 6) {
            HeaderTabScrollContainer(selectedScrollId: store.selectedWorkspaceId) {
                HStack(spacing: 12) {
                    ForEach(uniqueWorkspaces) { workspace in
                        workspaceTab(workspace)
                            .id(workspace.id)
                    }
                }
            }
            if store.hasAnyMulticaWorkspace || store.focusMineOnly {
                FocusMineToggleButton(
                    isActive: store.focusMineOnly,
                    hiddenCount: store.hiddenUnfocusedWorkspaceCount,
                    action: {
                        store.toggleFocusMineOnly()
                    }
                )
                .padding(.bottom, 5)
            }
            if store.hasClearableCompletedWorkspaces {
                ClearCompletedWorkspacesButton(
                    count: store.clearableCompletedWorkspaceCount,
                    action: {
                        store.clearCompletedWorkspaces()
                    }
                )
                .padding(.bottom, 5)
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
            Color.white.opacity(0.24)
        }
        let accentTint: Color? = if isRed {
            PulsePalette.coral
        } else if isWaiting {
            PulsePalette.amber
        } else {
            nil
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
            helpText: "\(workspace.projectName)\n\(abbreviateHome(workspace.cwd))",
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
                HStack(spacing: 12) {
                    ForEach(visibleSessions) { session in
                        sessionPill(session)
                            .id(session.sessionId)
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
    private let fadeWidth: CGFloat = 36
    private let barHeight: CGFloat = 30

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
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.90)) {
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
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: showLeadingFade)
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
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: showTrailingFade)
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
                    .padding(.leading, 2)
                    .padding(.trailing, 18)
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
                    .padding(.leading, 2)
                    .padding(.trailing, 18)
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

// MARK: - 轻盈无框 Tab 标签（纯字阶 + 贴底 1.5pt 羽化光带）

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

    private var indicatorTint: Color {
        accentTint ?? Color.white
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                StatusDot(
                    color: dotColor,
                    size: max(4.5, dotSize - 0.5),
                    glowing: dotGlowing
                )
                .opacity(isSelected || dotGlowing || isHovered ? 1.0 : 0.72)

                Text(title)
                    .font(isSelected ? NotchTypography.tabSelected : NotchTypography.tabIdle)
                    .tracking(isSelected ? -0.1 : 0)
                    .foregroundStyle(textColor)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)

                if let badgeText {
                    Text(badgeText)
                        .font(NotchTypography.microBadge)
                        .monospacedDigit()
                        .foregroundStyle(badgeColor.opacity(isSelected ? 1.0 : 0.78))
                        .fixedSize()
                }
            }
            .padding(.horizontal, 2)
            .padding(.top, 5)
            .padding(.bottom, 8)
            .frame(height: 30, alignment: .bottom)
            .overlay(alignment: .bottom) {
                // 贴底 1.5pt 两端羽化纤细指示光带（精准跟随 Tab 自身宽度，零盒零框）
                Capsule(style: .continuous)
                    .fill(
                        LinearGradient(
                            stops: [
                                .init(color: indicatorTint.opacity(0.0), location: 0.0),
                                .init(color: indicatorTint.opacity(isSelected ? 0.88 : 0.28), location: 0.22),
                                .init(color: indicatorTint.opacity(isSelected ? 0.94 : 0.28), location: 0.78),
                                .init(color: indicatorTint.opacity(0.0), location: 1.0),
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                    )
                    .frame(height: 1.5)
                    .padding(.horizontal, 2)
                    .opacity(isSelected ? 1.0 : (isHovered ? 0.48 : 0.0))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isHovered)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: isSelected)
        .help(helpText)
    }

    private var textColor: Color {
        if isSelected {
            return PulsePalette.primaryText
        }
        return isHovered ? Color.white.opacity(0.82) : Color.white.opacity(0.42)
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
                .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                .frame(width: 22, height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.11 : 0.0))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                        .strokeBorder(Color.white.opacity(isHovered ? 0.14 : 0.0), lineWidth: 0.5)
                )
                .contentShape(RoundedRectangle(cornerRadius: 6.5, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isHovered)
        .help(help)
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
                withAnimation(.spring(response: 0.24, dampingFraction: 0.88)) {
                    action()
                }
            }
        } label: {
            Image(systemName: "eraser")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.tertiaryText)
                .frame(width: 20, height: 20)
                .background(
                    Circle()
                        .fill(Color.white.opacity(isHovered ? 0.12 : 0.03))
                )
                .overlay(
                    Circle()
                        .stroke(Color.white.opacity(isHovered ? 0.16 : 0.0), lineWidth: 0.75)
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isHovered)
        .help("一键清理已完成任务 (\(count))")
        .accessibilityLabel("一键清理已完成任务")
    }
}

private struct FocusMineToggleButton: View {
    let isActive: Bool
    let hiddenCount: Int
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button {
            if reduceMotion {
                action()
            } else {
                withAnimation(.spring(response: 0.24, dampingFraction: 0.88)) {
                    action()
                }
            }
        } label: {
            HStack(spacing: 3.5) {
                Image(systemName: isActive ? "person.fill" : "person")
                    .font(.system(size: 8.5, weight: .semibold))
                Text("只看我的")
                    .font(isActive ? NotchTypography.microBadge : NotchTypography.microBadgeMedium)
                if isActive && hiddenCount > 0 {
                    Text("· 隐\(hiddenCount)")
                        .font(NotchTypography.microBadgeMedium)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.sky.opacity(0.88))
                }
            }
            .foregroundStyle(
                isActive
                    ? PulsePalette.sky
                    : (isHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
            )
            .padding(.horizontal, 7)
            .frame(height: 20)
            .background(
                Capsule(style: .continuous)
                    .fill(
                        isActive
                            ? PulsePalette.sky.opacity(isHovered ? 0.20 : 0.14)
                            : Color.white.opacity(isHovered ? 0.10 : 0.04)
                    )
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(
                        isActive
                            ? PulsePalette.sky.opacity(isHovered ? 0.44 : 0.32)
                            : Color.white.opacity(isHovered ? 0.18 : 0.09),
                        lineWidth: 0.75
                    )
            )
            .contentShape(Capsule(style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isHovered)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: isActive)
        .help("开启后仅展示本机任务、归属自己的 Multica 任务及已认领任务，并静默其他任务的折叠态红点与远程告警")
        .accessibilityLabel(isActive ? "关闭只看我的" : "开启只看我的")
    }
}
