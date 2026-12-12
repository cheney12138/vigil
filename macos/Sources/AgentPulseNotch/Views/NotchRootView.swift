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

    // MARK: - Motion

    /// 展开：水滴自然弹性下滴（略欠阻尼 → 到底轻轻回弹一次）。
    private var expandSpring: Animation { .spring(response: 0.42, dampingFraction: 0.76) }
    /// 收起：干脆利落贴手回弹进刘海，零拖尾滞后感。
    private var collapseSpring: Animation { .spring(response: 0.21, dampingFraction: 0.90) }
    /// 完成微展探出：克制舒展，柔和落位。
    private var peekShowSpring: Animation { .spring(response: 0.34, dampingFraction: 0.85) }
    /// 完成微展收回：干脆利落回弹进刘海。
    private var peekHideSpring: Animation { .spring(response: 0.26, dampingFraction: 0.94) }
    /// 展开态内容高度变化（如审批卡插入/收起）：与抽屉内 VStack 共用同一根弹簧，避免外框与内容脱节。
    private var contentResizeSpring: Animation { .spring(response: 0.30, dampingFraction: 0.88) }

    // MARK: - Body

    public var body: some View {
        let expanded = store.visualExpanded
        let peeking = !expanded && store.visualPeek && store.completionPeek != nil
        let peekSize = NotchGeometry.peekSize(for: metrics)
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
                .animation(reduceMotion ? nil : (expanded ? expandSpring : collapseSpring), value: expanded)
                .animation(reduceMotion ? nil : (peeking ? peekShowSpring : peekHideSpring), value: peeking)
                .animation(
                    (!reduceMotion && expanded) ? contentResizeSpring : nil,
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
                .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isHovered)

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
                    CompletionPeekBarView(
                        peek: peek,
                        onTap: handleCollapsedOrPeekTap,
                        onCopyFollowUp: { store.copyCompletionPeekFollowUp() },
                        onJumpToHost: { store.jumpFromCompletionPeek() }
                    )
                    .frame(width: peekSize.width, height: NotchGeometry.completionPeekShelfHeight, alignment: .top)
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

    var body: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(Color.white.opacity(0.06))
                .frame(height: 0.75)
                .padding(.horizontal, 18)

            HStack(alignment: .center, spacing: 10) {
                AgentLogoView(agentType: peek.agentType, isProcessing: false, size: 32)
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
                                stroke: followUpTint.opacity(0.32),
                                horizontalPadding: 11,
                                height: 28,
                                cornerRadius: 7,
                                font: .system(size: 11, weight: .semibold),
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
                                font: .system(size: 11, weight: .semibold),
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
                                height: 30,
                                cornerRadius: 8,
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
        .contentShape(Rectangle())
        .onTapGesture {
            onTap()
        }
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
