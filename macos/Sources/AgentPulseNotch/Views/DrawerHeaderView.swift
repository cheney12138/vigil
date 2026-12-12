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
        HStack(spacing: 0) {
            // 左中区（项目 / 作用域上下文导航）：无框空气感排布，选中光带贴底呼应 Hairline
            topSwitcher
                .padding(.trailing, 10)

            zoneDivider
                .padding(.trailing, 10)
                .padding(.bottom, 3)

            // 右区（高置信沉淀角标 + 收起控制）
            HStack(spacing: 6) {
                if store.unreadDistillCandidateCount > 0 {
                    DistillCandidateBadgeButton(count: store.unreadDistillCandidateCount) {
                        openExperienceDistillSettings()
                    }
                }
                HeaderCollapseIconButton(systemName: "chevron.up", help: "收起", action: onCollapse)
            }
            .fixedSize()
            .padding(.bottom, 3)
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 0)
    }

    private func openExperienceDistillSettings() {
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
        HStack(spacing: 8) {
            HeaderTabScrollContainer(selectedScrollId: store.selectedWorkspaceId) {
                HeaderStageSpotlightTrack(selectedId: store.selectedWorkspaceId) {
                    HStack(spacing: 14) {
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
                .padding(.bottom, 3)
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
                    HStack(spacing: 14) {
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
    private let fadeWidth: CGFloat = 36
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

// MARK: - 话剧舞台月白追光轨道（标准 sRGB 解析高斯光锥 + 贴面浅反光 + 1.25pt 镜面脚光，零硬边 / 零变色负担 / 零 blur）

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

/// 剧场月白追光光学画布（`Animatable` 驱动 120Hz 逐帧斜扫，静止时 0 CPU）：
/// - 恒定清透月白光（永不变色，避免抢夺状态圆点语义或发暗发褐）；
/// - 必须使用标准 sRGB（`.nonLinear`），避免 `.linear` gamma 2.2 提亮把柔雾变成实心帽壳；
/// - 逐 Retina 1px 无重叠 9 站高斯扫描线绘制修长光锥，底部仅贴合极浅台面微反光（无外扩帽檐）+ 1.25pt 镜面脚光。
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

    /// 精确 9 站高斯钟形曲线 exp(-5.0 * (2x - 1)^2)，确保光锥左右两侧在 sRGB 下丝滑归零、绝无硬边。
    private static let gaussianStops: [(location: CGFloat, weight: Double)] = [
        (0.00, 0.000),
        (0.11, 0.022),
        (0.22, 0.125),
        (0.35, 0.475),
        (0.50, 1.000),
        (0.65, 0.475),
        (0.78, 0.125),
        (0.89, 0.022),
        (1.00, 0.000),
    ]

    /// 恒定清透月白外雾色温（极克制微冷银白，避免纯黑底上发灰发闷）。
    private static let moonlightTint = Color(red: 0.89, green: 0.94, blue: 1.00)

    var body: some View {
        Canvas(opaque: false, colorMode: .nonLinear, rendersAsynchronously: false) { context, size in
            let height = max(24, size.height)
            let actorW = max(36, floorWidth)

            // 扫动戏剧能量：灯头滞后倾角 + 切换瞬间脉冲，静止时收敛为 0
            let tiltDelta = abs(floorX - lampX)
            let tiltEnergy = min(1.0, Double(tiltDelta) / 56.0)
            let motionBoost = min(1.0, tiltEnergy * 0.85 + max(0.0, sweepPulse) * 0.70)

            context.blendMode = .plusLighter

            // 1) 真实大气斜射柔光（无顶珠、无顶部水平切痕：顶边 0..85% 高度按平滑 S 曲线从纯黑渐亮，斜向左上 ~28° 柔和汇入底部居中脚光）
            let restTiltX: CGFloat = -16.0
            let topAnchorX = lampX + restTiltX

            let ambTopHalf = max(16.0, actorW * 0.24)
            let ambBottomHalf = max(30.0, actorW * 0.58)
            let coreTopHalf = max(7.0, min(14.0, actorW * 0.11))
            let coreBottomHalf = max(16.0, min(36.0, actorW * 0.28))

            let ambientPeak = 0.135 + 0.075 * motionBoost
            let corePeak = 0.115 + 0.085 * motionBoost

            let step: CGFloat = 0.5
            var y: CGFloat = 0.0
            while y < height {
                let sliceH = min(step, height - y)
                let sampleY = y + sliceH * 0.5
                let u = max(0.0, min(1.0, Double(sampleY / max(1, height))))
                let cx = topAnchorX + (floorX - topAnchorX) * CGFloat(u)

                // 自上而下平滑渐亮（y=0..4pt 近乎 0，彻底消除顶边硬切感，与上方纯黑刘海无痕融合）
                let verticalEnvelope = pow(Self.smoothstep(edge0: 0.0, edge1: 0.78, x: u), 1.15)

                // 1A) 外层月白柔雾：从左上暗部自然晕开至底部台面
                let ambHalf = ambTopHalf + (ambBottomHalf - ambTopHalf) * CGFloat(u)
                let ambAlpha = ambientPeak * verticalEnvelope
                if ambAlpha > 0.001 {
                    let ambRect = CGRect(x: cx - ambHalf, y: y, width: ambHalf * 2, height: sliceH)
                    context.fill(
                        Path(ambRect),
                        with: .linearGradient(
                            Self.gaussianGradient(color: Self.moonlightTint, peakAlpha: ambAlpha),
                            startPoint: CGPoint(x: ambRect.minX, y: sampleY),
                            endPoint: CGPoint(x: ambRect.maxX, y: sampleY)
                        )
                    )
                }

                // 1B) 中心斜向主光轴：静态极克制，切换 Tab 扫动时随 motionBoost 增强舞台追光张力
                let cHalf = coreTopHalf + (coreBottomHalf - coreTopHalf) * CGFloat(u)
                let cAlpha = corePeak * verticalEnvelope
                if cAlpha > 0.001 {
                    let cRect = CGRect(x: cx - cHalf, y: y, width: cHalf * 2, height: sliceH)
                    context.fill(
                        Path(cRect),
                        with: .linearGradient(
                            Self.gaussianGradient(color: Color.white, peakAlpha: cAlpha),
                            startPoint: CGPoint(x: cRect.minX, y: sampleY),
                            endPoint: CGPoint(x: cRect.maxX, y: sampleY)
                        )
                    )
                }

                y += step
            }

            // 2) 舞台台面极浅贴地反光（光线撞击黑曜石地面的二次漫反射，严格居中于 floorX，紧凑贴底不压字）
            let floorGlowRx = max(20, actorW * 0.52)
            let floorGlowRy: CGFloat = 3.2
            Self.drawSoftEllipticalPool(
                in: &context,
                center: CGPoint(x: floorX, y: height - 0.8),
                rx: floorGlowRx,
                ry: floorGlowRy,
                stops: [
                    .init(color: Color.white.opacity(0.17 + 0.07 * motionBoost), location: 0.0),
                    .init(color: Self.moonlightTint.opacity(0.055 + 0.025 * motionBoost), location: 0.48),
                    .init(color: Self.moonlightTint.opacity(0.0), location: 1.0),
                ]
            )

            // 4) 黑曜石地平线 1.25pt 月白镜面脚光（精准贴底衔接 Hairline）
            let rimWidth = max(24, actorW * 0.84)
            let rimRect = CGRect(
                x: floorX - rimWidth * 0.5,
                y: height - 1.25,
                width: rimWidth,
                height: 1.25
            )
            let rimGradient = Gradient(stops: [
                .init(color: Self.moonlightTint.opacity(0.0), location: 0.00),
                .init(color: Self.moonlightTint.opacity(0.16), location: 0.16),
                .init(color: Self.moonlightTint.opacity(0.58), location: 0.36),
                .init(color: Color.white.opacity(0.88 + 0.08 * motionBoost), location: 0.50),
                .init(color: Self.moonlightTint.opacity(0.58), location: 0.64),
                .init(color: Self.moonlightTint.opacity(0.16), location: 0.84),
                .init(color: Self.moonlightTint.opacity(0.0), location: 1.00),
            ])
            context.fill(
                Path(roundedRect: rimRect, cornerRadius: 0.625),
                with: .linearGradient(
                    rimGradient,
                    startPoint: CGPoint(x: rimRect.minX, y: rimRect.midY),
                    endPoint: CGPoint(x: rimRect.maxX, y: rimRect.midY)
                )
            )
        }
    }

    private static func gaussianGradient(color: Color, peakAlpha: Double) -> Gradient {
        Gradient(
            stops: gaussianStops.map { stop in
                .init(color: color.opacity(peakAlpha * stop.weight), location: stop.location)
            }
        )
    }

    private static func drawSoftEllipticalPool(
        in context: inout GraphicsContext,
        center: CGPoint,
        rx: CGFloat,
        ry: CGFloat,
        stops: [Gradient.Stop]
    ) {
        guard rx > 0.5, ry > 0.5 else { return }
        context.drawLayer { layer in
            layer.translateBy(x: center.x, y: center.y)
            layer.scaleBy(x: 1.0, y: ry / rx)
            let circleRect = CGRect(x: -rx, y: -rx, width: rx * 2, height: rx * 2)
            layer.fill(
                Path(ellipseIn: circleRect),
                with: .radialGradient(
                    Gradient(stops: stops),
                    center: .zero,
                    startRadius: 0,
                    endRadius: rx
                )
            )
        }
    }

    private static func smoothstep(edge0: Double, edge1: Double, x: Double) -> Double {
        guard edge1 > edge0 else { return x >= edge1 ? 1.0 : 0.0 }
        let t = min(max((x - edge0) / (edge1 - edge0), 0.0), 1.0)
        return t * t * (3.0 - 2.0 * t)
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
    @State private var sweepPulse: Double = 0.0
    @State private var hasPositioned = false
    @State private var burstResetTask: Task<Void, Never>?

    var body: some View {
        content()
            .padding(.leading, 12)
            .padding(.trailing, 32)
            .frame(maxWidth: .infinity, alignment: .leading)
            .coordinateSpace(name: HeaderStageTrackSpace.name)
            .background {
                if hasPositioned && floorWidth > 0 {
                    StageSpotlightCanvas(
                        lampX: lampX,
                        floorX: floorX,
                        floorWidth: floorWidth,
                        sweepPulse: sweepPulse
                    )
                    .allowsHitTesting(false)
                }
            }
            .onPreferenceChange(HeaderStageTabFramesKey.self) { nextFrames in
                tabFrames = nextFrames
                syncSpotlight(animated: hasPositioned)
            }
            .onChange(of: selectedId) { _, _ in
                syncSpotlight(animated: true)
            }
            .onDisappear {
                burstResetTask?.cancel()
                burstResetTask = nil
            }
    }

    private func syncSpotlight(animated: Bool) {
        guard let selectedId, let rect = tabFrames[selectedId], rect.width > 1 else {
            return
        }
        let targetX = rect.midX
        let targetW = rect.width
        let distance = abs(targetX - floorX)

        if !hasPositioned || !animated || reduceMotion {
            lampX = targetX
            floorX = targetX
            floorWidth = targetW
            sweepPulse = 0.0
            hasPositioned = true
            return
        }

        // 近临界阻尼双弹簧：落点干脆先到位，高空灯头略滞后优雅斜扫回正
        withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
            floorX = targetX
            floorWidth = targetW
        }
        withAnimation(.spring(response: 0.50, dampingFraction: 0.82)) {
            lampX = targetX
        }

        if distance > 8 {
            burstResetTask?.cancel()
            withAnimation(.easeOut(duration: 0.11)) {
                sweepPulse = 1.0
            }
            burstResetTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 140_000_000)
                guard !Task.isCancelled else { return }
                withAnimation(.easeOut(duration: 0.34)) {
                    sweepPulse = 0.0
                }
            }
        }
    }
}

// MARK: - 轻盈无框 Tab 标签（纯字阶，聚光灯轨道接管选中光效）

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
            .padding(.horizontal, 4)
            .padding(.top, 5)
            .padding(.bottom, 7)
            .frame(height: 28, alignment: .bottom)
            .overlay(alignment: .bottom) {
                // 未选中项悬停时的轻柔脚灯微提示（选中态由全局舞台追光灯接管）
                if !isSelected {
                    Capsule(style: .continuous)
                        .fill(
                            LinearGradient(
                                stops: [
                                    .init(color: indicatorTint.opacity(0.0), location: 0.0),
                                    .init(color: indicatorTint.opacity(0.28), location: 0.26),
                                    .init(color: indicatorTint.opacity(0.28), location: 0.74),
                                    .init(color: indicatorTint.opacity(0.0), location: 1.0),
                                ],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                        )
                        .frame(height: 1.25)
                        .padding(.horizontal, 4)
                        .opacity(isHovered ? 0.62 : 0.0)
                }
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
        return isHovered ? Color.white.opacity(0.78) : Color.white.opacity(0.38)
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
            HStack(spacing: 3.5) {
                Image(systemName: "sparkles")
                    .font(.system(size: 9, weight: .semibold))
                Text(badgeText)
                    .font(NotchTypography.microBadge)
                    .monospacedDigit()
                    .lineLimit(1)
            }
            .foregroundStyle(isHovered ? PulsePalette.sky : PulsePalette.sky.opacity(0.88))
            .padding(.horizontal, 7)
            .frame(height: 22)
            .background(
                Capsule(style: .continuous)
                    .fill(PulsePalette.sky.opacity(isHovered ? 0.16 : 0.10))
            )
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(PulsePalette.sky.opacity(isHovered ? 0.30 : 0.18), lineWidth: 0.5)
            )
            .contentShape(Capsule(style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isHovered)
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
                withAnimation(.spring(response: 0.24, dampingFraction: 0.88)) {
                    action()
                }
            }
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "eraser")
                    .font(.system(size: 9, weight: .medium))
                Text("清已结束")
                    .font(NotchTypography.microBadgeMedium)
                    .lineLimit(1)
            }
            .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
            .padding(.horizontal, 7)
            .frame(height: 22)
            .background(
                RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.11 : 0.05))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6.5, style: .continuous)
                    .strokeBorder(Color.white.opacity(isHovered ? 0.16 : 0.10), lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6.5, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isHovered)
        .help("清空已结束的任务记录（不影响本地代码文件）")
        .accessibilityLabel("清空已结束的任务记录（\(count) 个）")
    }
}
