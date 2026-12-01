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

    @State private var isHovered = false

    public init(store: PulseStore, metrics: NotchMetrics, onToggleExpanded: @escaping () -> Void) {
        self.store = store
        self.metrics = metrics
        self.onToggleExpanded = onToggleExpanded
    }

    // MARK: - Motion

    /// 展开：水滴自然弹性下滴（略欠阻尼 → 到底轻轻回弹一次）。
    private var expandSpring: Animation { .spring(response: 0.42, dampingFraction: 0.76) }
    /// 收起：干脆上弹回刘海，不留拖尾抖动。
    private var collapseSpring: Animation { .spring(response: 0.28, dampingFraction: 0.92) }

    // MARK: - Body

    public var body: some View {
        let expanded = store.visualExpanded
        // 展开态高度随内容自适应（见 ExpandedDrawerView 的 PreferenceKey 回调）：
        // 顶边永远贴死屏幕顶部，只伸缩底边。
        let expandedHeight = min(
            max(store.desiredExpandedHeight, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
        let islandSize = expanded
            ? CGSize(width: metrics.expandedSize.width, height: expandedHeight)
            : metrics.collapsedSize
        let shape = NotchShape(
            topEarWidth: expanded ? NotchShape.expandedEarWidth : NotchShape.collapsedEarWidth,
            bottomRadius: expanded ? NotchShape.expandedCornerRadius : NotchShape.collapsedCornerRadius
        )

        ZStack(alignment: .top) {
            // 窗口画布：展开态左 / 右 / 下各有 18pt 透明呼吸区，纯承接不拦截点击。
            Color.clear
                .allowsHitTesting(false)

            island(shape: shape, size: islandSize, expanded: expanded)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .animation(expanded ? expandSpring : collapseSpring, value: expanded)
        .animation(.easeOut(duration: 0.18), value: expandedHeight)
        .animation(.easeOut(duration: 0.14), value: isHovered)
        .accessibilityElement(children: .contain)
    }

    // MARK: - 物理岛体

    /// 岛体载体：几何随 `visualExpanded` 插值（宽高 / 底圆角 / 外耳都由 NotchShape 的
    /// `animatableData` 平滑过渡），阴影只加在它身上，收起态恒为 0 —— 零矩形灰边。
    private func island(shape: NotchShape, size: CGSize, expanded: Bool) -> some View {
        ZStack(alignment: .top) {
            // 物理刘海底色
            shape.fill(PulsePalette.island)

            // 极淡的顶部微光，制造磨砂玻璃的「有厚度」错觉（不用 blur）
            shape.fill(
                LinearGradient(
                    colors: [Color.white.opacity(0.045), Color.white.opacity(0.012)],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )

            // 悬停微亮（仅折叠态）
            shape.fill(Color.white.opacity(isHovered && !expanded ? 0.05 : 0))

            // 内容被水滴形状严密裁切，超出的部分（展开抽屉在折叠尺寸下）绝不外溢
            drawerContent(expanded: expanded)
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
        // 贴身柔影：展开态一点点落地感，收起态恒为 0；极轻的 opacity + 小半径
        // 才是 Apple 的贴身影，太大太黑会在底部糊出一块厚黑块。
        .shadow(
            color: Color.black.opacity(expanded ? 0.16 : 0),
            radius: expanded ? 6 : 0,
            x: 0,
            y: expanded ? 2 : 0
        )
    }

    // MARK: - 折叠 / 展开内容（同一 ZStack，靠 opacity + 位移交叉过渡）

    private func drawerContent(expanded: Bool) -> some View {
        // 抽屉内部高度跟随内容自适应高度，不再硬编码死在 540。
        let drawerHeight = min(
            max(store.desiredExpandedHeight, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )

        return ZStack(alignment: .top) {
            // 展开抽屉：固定 610 宽排版，随水滴下滴轻微下滑 + 放大显现
            ExpandedDrawerView(
                store: store,
                metrics: metrics,
                onCollapse: toggleExpanded
            )
            .frame(width: metrics.expandedSize.width, height: drawerHeight, alignment: .top)
            .offset(y: expanded ? 0 : -14)
            .scaleEffect(expanded ? 1 : 0.96, anchor: .top)
            .opacity(expanded ? 1 : 0)
            .allowsHitTesting(expanded)

            // 折叠胶囊：只在未视觉展开时可见，随展开快速淡出，不与抽屉重叠
            CollapsedPillView(
                store: store,
                metrics: metrics,
                isHovered: isHovered,
                onTap: toggleExpanded
            )
            .frame(width: metrics.collapsedSize.width, height: metrics.collapsedSize.height)
            .opacity(expanded ? 0 : 1)
            .allowsHitTesting(!expanded)
        }
    }

    // MARK: - 交互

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
