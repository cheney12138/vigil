import SwiftUI

// ============================================================================
// NotchRootView — 刘海灵动岛根视图（由 Track B 的 NotchPanelController 挂载）
//
// 职责：
//   1. 画出深黑磨砂的物理刘海外壳（NotchShape 填充 + 1px 描边 + 顶部微光渐变）；
//   2. 跟随 `store.visualExpanded` 做「水滴从刘海滴落 / 回弹收起」的物理形变；
//   3. 收起态绝不在岛外弹出任何长条/横幅/悬浮提示，告警只收敛在岛体本身标红；
//   4. 承载悬停微亮与点击展开的命中区域，并把展开动作回抛给宿主窗口控制器。
//
// 两阶段编排（见 NotchPanelController.handleExpansionChange）：
//   NSPanel 先把画布撑到「岛体 + 展开态 18pt 阴影呼吸区」，下一帧才把 visualExpanded
//   置 true —— 所以这里永远从 collapsedSize 起手，岛体在屏幕上不会先跳一下。
//
// 几何约定：窗口画布可能比岛体大（展开态左 / 右 / 下各留阴影余量），
//   所以外层用 clear 画布承接，岛体严格「水平居中 + 顶部贴 y = 0」。
//
// macOS 26 避坑：不使用任何 `.blur(...)` / `.compositingGroup()`；
// 动效只用 Shape 几何插值 + clipShape + opacity + offset + scaleEffect + spring。
// ============================================================================

public struct NotchRootView: View {
    private let store: PulseStore
    private let metrics: NotchMetrics
    private let onToggleExpanded: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false
    /// 缓存最近一次微展内容，确保 1.85s 到期收回的弹簧过程中底栏平滑上滑淡出而非首帧瞬时卸载。
    @State private var displayedPeek: PulseStore.CompletionPeekState?

    public init(store: PulseStore, metrics: NotchMetrics, onToggleExpanded: @escaping () -> Void) {
        self.store = store
        self.metrics = metrics
        self.onToggleExpanded = onToggleExpanded
    }

    // MARK: - Body

    public var body: some View {
        let expanded = store.visualExpanded
        let activePeek = store.completionPeek ?? displayedPeek
        let peeking = !expanded && store.visualPeek && store.completionPeek != nil
        let isRolloverPeek = activePeek?.isPersistentRollover == true
        let peekSize = NotchGeometry.peekSize(for: metrics, isRollover: isRolloverPeek)
        // 展开态高度随内容自适应（见 ExpandedDrawerView 的 PreferenceKey 回调）：
        // 顶边永远贴死屏幕顶部，只伸缩底边。
        let expandedHeight = min(
            max(store.desiredExpandedHeight, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
        let islandSize = expanded
            ? CGSize(width: metrics.expandedSize.width, height: expandedHeight)
            : (peeking ? peekSize : metrics.collapsedSize)
        let shape = NotchShape(
            topEarWidth: expanded ? NotchShape.expandedEarWidth : (peeking ? 8 : NotchShape.collapsedEarWidth),
            bottomRadius: expanded ? NotchShape.expandedCornerRadius : (peeking ? 16 : NotchShape.collapsedCornerRadius)
        )

        ZStack(alignment: .top) {
            // 窗口画布：展开态与微展态左 / 右 / 下各有 18pt 透明呼吸区，纯承接不拦截点击。
            Color.clear
                .allowsHitTesting(false)

            island(shape: shape, size: islandSize, expanded: expanded, peeking: peeking, peekSize: peekSize)
                .animation(reduceMotion ? nil : (expanded ? NotchMotion.panelExpand : NotchMotion.panelCollapse), value: expanded)
                .animation(reduceMotion ? nil : (peeking ? NotchMotion.panelExpand : NotchMotion.panelCollapse), value: peeking)
                .animation(
                    (!reduceMotion && expanded) ? NotchMotion.contentResize : nil,
                    value: expandedHeight
                )
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .environment(store)
        .accessibilityElement(children: .contain)
        .onAppear {
            if let current = store.completionPeek {
                displayedPeek = current
            }
        }
        .onChange(of: store.completionPeek) { _, next in
            if let next {
                displayedPeek = next
            }
        }
    }

    // MARK: - 物理岛体

    /// 岛体载体：几何随 `visualExpanded` 插值（宽高 / 底圆角 / 外耳都由 NotchShape 的
    /// `animatableData` 平滑过渡），阴影只加在底层纯黑形状上，收起态恒为 0 —— 零矩形灰边。
    private func island(
        shape: NotchShape,
        size: CGSize,
        expanded: Bool,
        peeking: Bool,
        peekSize: CGSize
    ) -> some View {
        ZStack(alignment: .top) {
            // 物理刘海底色（贴身柔影仅挂在纯黑形状上，与内部 ScrollView 裁切解耦）
            shape.fill(PulsePalette.island)
                .shadow(
                    color: Color.black.opacity(expanded ? 0.22 : (peeking ? 0.16 : 0)),
                    radius: expanded ? 6 : (peeking ? 5 : 0),
                    x: 0,
                    y: expanded ? 3 : (peeking ? 2 : 0)
                )

            // 极淡的顶部微光，制造磨砂玻璃的「有厚度」错觉（不用 blur）
            shape.fill(
                LinearGradient(
                    colors: [Color.white.opacity(0.045), Color.white.opacity(0.012)],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )

            // 悬停微亮（仅折叠态/微展态，只局部作用在此高光层）
            shape.fill(Color.white.opacity(isHovered && !expanded ? 0.05 : 0))
                .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)

            // 内容被水滴形状严密裁切，超出的部分（展开抽屉在折叠尺寸下）绝不外溢
            drawerContent(expanded: expanded, peeking: peeking, peekSize: peekSize)
                .frame(width: size.width, height: size.height, alignment: .top)
                .clipShape(shape)

            // 1px 细腻描边（画在裁切之外，保证描边不被切掉一半；收起态绝不画红线）
            shape.stroke(Color.white.opacity(0.09), lineWidth: 1)
        }
        .frame(width: size.width, height: size.height, alignment: .top)
        .contentShape(shape)
        .onHover { hovering in
            isHovered = hovering
        }
    }

    // MARK: - 折叠 / 微展 / 展开内容（同一 ZStack，靠 opacity + 位移交叉过渡）

    private func drawerContent(expanded: Bool, peeking: Bool, peekSize: CGSize) -> some View {
        // 抽屉内部高度跟随内容自适应高度，不再硬编码死在 540。
        let drawerHeight = min(
            max(store.desiredExpandedHeight, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
        let collapsedOrPeekWidth = peeking ? peekSize.width : metrics.collapsedSize.width
        let collapsedOrPeekHeight = peeking ? peekSize.height : metrics.collapsedSize.height

        return ZStack(alignment: .top) {
            // 展开抽屉：固定 610 宽排版，随水滴下滴轻微下滑 + 放大显现
            ExpandedDrawerView(
                store: store,
                metrics: metrics,
                onCollapse: toggleExpanded
            )
            .frame(width: metrics.expandedSize.width, height: drawerHeight, alignment: .top)
            .offset(y: (expanded || reduceMotion) ? 0 : -14)
            .scaleEffect((expanded || reduceMotion) ? 1 : 0.96, anchor: .top)
            .opacity(expanded ? 1 : 0)
            .allowsHitTesting(expanded)

            // 折叠 / 微展态：只在未视觉展开时可见，随展开快速淡出，不与抽屉重叠
            VStack(spacing: 0) {
                CollapsedPillView(
                    store: store,
                    metrics: metrics,
                    isHovered: isHovered,
                    onTap: handleCollapsedOrPeekTap,
                    containerWidth: collapsedOrPeekWidth,
                    topEarInset: peeking ? 8 : NotchShape.collapsedEarWidth
                )
                .frame(width: collapsedOrPeekWidth, height: metrics.collapsedSize.height)

                if let peek = store.completionPeek ?? displayedPeek {
                    let shelfHeight = peek.isPersistentRollover
                        ? NotchGeometry.rolloverPeekShelfHeight
                        : NotchGeometry.completionPeekShelfHeight
                    CompletionPeekBarView(
                        peek: peek,
                        onTap: handleCollapsedOrPeekTap,
                        onCopyFollowUp: { store.copyCompletionPeekFollowUp() },
                        onJumpToHost: { store.jumpFromCompletionPeek() },
                        onCopyRolloverHandoff: {
                            store.copyCompletionPeekRolloverHandoff(dismissImmediately: false)
                        },
                        onDismissRolloverAfterCopy: {
                            store.dismissCompletionPeek()
                        },
                        onDismissRollover: {
                            store.dismissCompletionPeekRolloverForCurrentTurn()
                        }
                    )
                    .frame(width: peekSize.width, height: shelfHeight, alignment: .top)
                    .opacity(peeking ? 1 : 0)
                    .offset(y: (peeking || reduceMotion) ? 0 : -4)
                    .allowsHitTesting(peeking)
                }
            }
            .frame(width: collapsedOrPeekWidth, height: collapsedOrPeekHeight, alignment: .top)
            .opacity(expanded ? 0 : 1)
            .allowsHitTesting(!expanded)
        }
    }

    // MARK: - 交互

    private func handleCollapsedOrPeekTap() {
        if store.completionPeek != nil {
            store.activateCompletionPeek()
        } else {
            toggleExpanded()
        }
    }

    /// 展开动作优先交给宿主（它要同步编排 NSPanel 的 frame 与 visualExpanded）。
    /// 若宿主的回调只做窗口尺寸、没有翻转 store，则在这里兜底翻转，
    /// 保证「点了没反应」永远不会发生。
    private func toggleExpanded() {
        let wasExpanded = store.isExpanded
        onToggleExpanded()
        if store.isExpanded == wasExpanded {
            store.toggleExpanded()
        }
    }
}

// MARK: - 完成微展底栏（5 秒交付速览条）

struct CompletionPeekBarView: View {
    let peek: PulseStore.CompletionPeekState
    let onTap: () -> Void
    var onCopyFollowUp: (() -> Void)? = nil
    var onJumpToHost: (() -> Void)? = nil
    var onCopyRolloverHandoff: (() -> Void)? = nil
    var onDismissRolloverAfterCopy: (() -> Void)? = nil
    var onDismissRollover: (() -> Void)? = nil

    @State private var didCopyRolloverHandoff = false
    @State private var copiedResetTask: Task<Void, Never>?

    private var statusColor: Color {
        switch peek.tone {
        case .success: return PulsePalette.emerald
        case .warn: return PulsePalette.warn
        case .failed: return PulsePalette.coral
        }
    }

    private var trimmedFollowUpPrompt: String? {
        guard let raw = peek.followUpPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var canJumpToHost: Bool {
        !peek.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !peek.sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var resolvedRolloverCopy: SessionHygieneRolloverCopy? {
        peek.rolloverHygiene.map { SessionHygieneRolloverCopy.resolve(for: $0) }
    }

    private var resolvedRolloverTitle: String {
        if let explicit = peek.rolloverTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        if let copy = resolvedRolloverCopy {
            return copy.peekTitle
        }
        return "会话已达换窗水位 · 建议开新窗"
    }

    private var resolvedRolloverMetrics: String {
        if let explicit = peek.rolloverMetrics?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        if let copy = resolvedRolloverCopy {
            return copy.compactMetrics
        }
        return peek.subtitle
    }

    private var resolvedRolloverProjectName: String? {
        let project = peek.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !project.isEmpty {
            return project
        }
        let fallback = peek.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return fallback.isEmpty ? nil : fallback
    }

    var body: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(Color.white.opacity(0.06))
                .frame(height: 0.75)
                .padding(.horizontal, 18)

            if peek.isPersistentRollover {
                rolloverSpeechCalloutBody
            } else {
                standardCompletionBody
            }
        }
        .contentShape(Rectangle())
        .onTapGesture {
            onTap()
        }
        .onDisappear {
            copiedResetTask?.cancel()
            copiedResetTask = nil
            didCopyRolloverHandoff = false
        }
    }

    /// 手办右侧克制显眼的换窗/减负驻留卡：采用深曜石中性底座 + 细描边 + 轻重分级微标，
    /// 摒弃厚重黄框与尖角气泡，全程零闪烁稳态驻留。
    private var rolloverSpeechCalloutBody: some View {
        let tier = resolvedRolloverCopy?.tier ?? .rolloverRecommended
        let badgeTitle = resolvedRolloverCopy?.badgeTitle ?? "建议开新窗"
        let actionTitle = resolvedRolloverCopy?.compactActionTitle ?? "复制摘要·开新窗"
        let copiedTitle = tier == .compactRecoverable ? "已复制 /compact" : "已复制·去开新窗"
        let actionIcon = tier == .compactRecoverable ? "text.badge.minus" : "plus.square.on.square"

        let accentColor: Color = {
            switch tier {
            case .compactRecoverable: return PulsePalette.sky
            case .rolloverRecommended: return PulsePalette.warn
            case .urgentRollover: return PulsePalette.coral
            }
        }()
        let cardFill: Color = tier == .urgentRollover
            ? PulsePalette.coral.opacity(0.07)
            : Color.white.opacity(0.06)
        let cardStroke: Color = {
            switch tier {
            case .compactRecoverable: return Color.white.opacity(0.14)
            case .rolloverRecommended: return PulsePalette.warn.opacity(0.26)
            case .urgentRollover: return PulsePalette.coral.opacity(0.28)
            }
        }()
        let buttonFill: Color = {
            if didCopyRolloverHandoff { return PulsePalette.emerald.opacity(0.20) }
            switch tier {
            case .compactRecoverable: return Color.white.opacity(0.13)
            case .rolloverRecommended, .urgentRollover: return Color.white.opacity(0.90)
            }
        }()
        let buttonForeground: Color = {
            if didCopyRolloverHandoff { return PulsePalette.emerald }
            switch tier {
            case .compactRecoverable: return PulsePalette.primaryText
            case .rolloverRecommended, .urgentRollover: return PulsePalette.darkButtonLabel
            }
        }()
        let buttonStroke: Color = {
            if didCopyRolloverHandoff { return PulsePalette.emerald.opacity(0.28) }
            return Color.clear
        }()

        return HStack(alignment: .center, spacing: 10) {
            AgentLogoView(agentType: peek.agentType, isProcessing: false, size: 38)
                .fixedSize()

            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .center, spacing: 6) {
                        Text(badgeTitle)
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(accentColor)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(accentColor.opacity(0.14))
                            )
                            .fixedSize()

                        Text(resolvedRolloverTitle)
                            .font(NotchTypography.rowPrimaryStrong)
                            .foregroundStyle(PulsePalette.primaryText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    HStack(alignment: .center, spacing: 5) {
                        if let projectName = resolvedRolloverProjectName {
                            Text(projectName)
                                .font(NotchTypography.rowSecondaryStrong)
                                .foregroundStyle(PulsePalette.bodyText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .layoutPriority(1)

                            Text("·")
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.metaText)
                                .fixedSize()
                        }

                        Text(resolvedRolloverMetrics)
                            .font(NotchTypography.rowSecondary)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                HStack(alignment: .center, spacing: 5) {
                    Button {
                        guard !didCopyRolloverHandoff else { return }
                        onCopyRolloverHandoff?()
                        didCopyRolloverHandoff = true
                        copiedResetTask?.cancel()
                        copiedResetTask = Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(1050))
                            guard !Task.isCancelled else { return }
                            didCopyRolloverHandoff = false
                            onDismissRolloverAfterCopy?()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: didCopyRolloverHandoff ? "checkmark" : actionIcon)
                                .font(NotchTypography.rowSecondaryStrong)
                            Text(didCopyRolloverHandoff ? copiedTitle : actionTitle)
                                .font(NotchTypography.rowSecondaryStrong)
                                .lineLimit(1)
                        }
                        .foregroundStyle(buttonForeground)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 28, maxHeight: 28)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(buttonFill)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(buttonStroke, lineWidth: 0.75)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .help(
                        tier == .compactRecoverable
                            ? "复制 /compact 到剪贴板，贴入当前对话即可清理历史图片提速"
                            : "复制轻装交接摘要到剪贴板，直接新建对话窗口粘贴继续（不会关闭当前窗口）"
                    )

                    Button {
                        onDismissRollover?()
                    } label: {
                        Image(systemName: "xmark")
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.metaText)
                            .frame(width: 24, height: 24)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.05))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("仅忽略本轮提醒（若继续在本窗口对话，下轮结束后仍会提醒）")
                }
                .fixedSize()
                .layoutPriority(1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(cardFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(cardStroke, lineWidth: 0.75)
            )
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
    }

    private var standardCompletionBody: some View {
        HStack(alignment: .center, spacing: 10) {
            AgentLogoView(agentType: peek.agentType, isProcessing: false, size: 38)
                .fixedSize()

            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .center, spacing: 5) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 6, height: 6)

                    Text(peek.title)
                        .font(NotchTypography.compactTitle)
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if peek.remainingBusyCount > 0 {
                        Text("· 余 \(peek.remainingBusyCount) 运行中")
                            .font(NotchTypography.rowSecondary)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }

                Text(peek.subtitle)
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            if trimmedFollowUpPrompt != nil || canJumpToHost {
                Spacer(minLength: 6)

                HStack(alignment: .center, spacing: 6) {
                    if trimmedFollowUpPrompt != nil {
                        let followUpTint = peek.tone == .failed ? PulsePalette.coral : PulsePalette.warn
                        compactPeekButton(
                            title: "复制追问",
                            foreground: followUpTint,
                            fill: followUpTint.opacity(0.14),
                            stroke: followUpTint.opacity(0.28),
                            horizontalPadding: 11,
                            height: 28,
                            cornerRadius: 7,
                            font: NotchTypography.rowPrimaryStrong,
                            action: { onCopyFollowUp?() }
                        )
                        compactPeekButton(
                            title: "去窗口",
                            systemImage: "arrow.up.forward",
                            foreground: PulsePalette.primaryText.opacity(0.92),
                            fill: Color.white.opacity(0.09),
                            stroke: Color.white.opacity(0.16),
                            horizontalPadding: 12,
                            height: 28,
                            cornerRadius: 7,
                            font: NotchTypography.rowPrimaryStrong,
                            action: { onJumpToHost?() }
                        )
                        .help("跳转到对应工具窗口")
                    } else if canJumpToHost {
                        compactPeekButton(
                            title: "去窗口",
                            systemImage: "arrow.up.forward",
                            foreground: PulsePalette.primaryText.opacity(0.95),
                            fill: Color.white.opacity(0.10),
                            stroke: Color.white.opacity(0.18),
                            horizontalPadding: 14,
                            height: 28,
                            cornerRadius: 7,
                            font: NotchTypography.compactTitle,
                            minWidth: 76,
                            action: { onJumpToHost?() }
                        )
                        .help("跳转到对应工具窗口")
                    }
                }
                .fixedSize()
                .layoutPriority(1)
            }
        }
        .padding(.horizontal, 18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
    }

    private func compactPeekButton(
        title: String,
        systemImage: String? = nil,
        foreground: Color,
        fill: Color,
        stroke: Color,
        horizontalPadding: CGFloat = 10,
        height: CGFloat = 28,
        cornerRadius: CGFloat = 7,
        font: Font = NotchTypography.rowSecondaryStrong,
        minWidth: CGFloat? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(title)
                    .font(font)
                    .lineLimit(1)
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 10, weight: .semibold))
                }
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, horizontalPadding)
            .frame(minWidth: minWidth, minHeight: height, maxHeight: height)
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(fill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(stroke, lineWidth: 0.75)
            )
            .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
    }
}
