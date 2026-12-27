import Observation
import SwiftUI

// ============================================================================
// FloatingWindowShadeState — 自由浮窗卷帘过渡共享状态
//
// 让 NSHostingView 内的展开态与静默长条在 NSPanel 缩放动画期间同步驻留并锁定
// 顶边与水平锚点，杜绝切换瞬间的垂直居中跳变与水平裁剪。
// ============================================================================

@Observable
@MainActor
final class FloatingWindowShadeState {
    var isShadedTarget: Bool
    var isTransitioning: Bool = false
    var isUserDragging: Bool = false
    var isPanelVisible: Bool = true
    var horizontalAnchor: HorizontalAlignment = .leading
    var dockedEdge: FloatingDockEdge = .none
    var isSideStripCollapsed: Bool = false
    var isSideStripCurtain: Bool = false
    var curtainProgress: CGFloat
    var isCollapsingCurtain: Bool = false
    var curtainBarLocalRect: CGRect = .zero
    var curtainExpandedLocalRect: CGRect = .zero
    var isHeightMorphing: Bool = false
    var heightMorphProgress: CGFloat = 1
    var heightMorphStartLocalRect: CGRect = .zero
    var heightMorphTargetLocalRect: CGRect = .zero
    var magneticPreviewEdge: FloatingDockEdge = .none
    var magneticPreviewIntensity: CGFloat = 0
    var magneticPreviewLocked: Bool = false
    var magneticLatchPulseGeneration: UInt64 = 0

    init(
        isShadedTarget: Bool,
        isTransitioning: Bool = false,
        isUserDragging: Bool = false,
        isPanelVisible: Bool = true,
        horizontalAnchor: HorizontalAlignment = .leading,
        dockedEdge: FloatingDockEdge = .none,
        isSideStripCollapsed: Bool = false,
        curtainProgress: CGFloat? = nil,
        isCollapsingCurtain: Bool = false,
        curtainBarLocalRect: CGRect = .zero,
        curtainExpandedLocalRect: CGRect = .zero
    ) {
        self.isShadedTarget = isShadedTarget
        self.isTransitioning = isTransitioning
        self.isUserDragging = isUserDragging
        self.isPanelVisible = isPanelVisible
        self.horizontalAnchor = horizontalAnchor
        self.dockedEdge = dockedEdge
        self.isSideStripCollapsed = isSideStripCollapsed
        self.curtainProgress = curtainProgress ?? (isShadedTarget ? 0 : 1)
        self.isCollapsingCurtain = isCollapsingCurtain
        self.curtainBarLocalRect = curtainBarLocalRect
        self.curtainExpandedLocalRect = curtainExpandedLocalRect
    }
}

struct AnimatableUnevenRoundedRect: InsettableShape {
    var topLeading: CGFloat
    var bottomLeading: CGFloat
    var bottomTrailing: CGFloat
    var topTrailing: CGFloat
    var insetAmount: CGFloat = 0

    init(radii: RectangleCornerRadii, insetAmount: CGFloat = 0) {
        self.topLeading = radii.topLeading
        self.bottomLeading = radii.bottomLeading
        self.bottomTrailing = radii.bottomTrailing
        self.topTrailing = radii.topTrailing
        self.insetAmount = insetAmount
    }

    var animatableData: AnimatablePair<
        AnimatablePair<CGFloat, CGFloat>,
        AnimatablePair<CGFloat, CGFloat>
    > {
        get {
            AnimatablePair(
                AnimatablePair(topLeading, bottomLeading),
                AnimatablePair(bottomTrailing, topTrailing)
            )
        }
        set {
            topLeading = newValue.first.first
            bottomLeading = newValue.first.second
            bottomTrailing = newValue.second.first
            topTrailing = newValue.second.second
        }
    }

    func inset(by amount: CGFloat) -> AnimatableUnevenRoundedRect {
        var copy = self
        copy.insetAmount += amount
        return copy
    }

    func path(in rect: CGRect) -> Path {
        let insetRect = rect.insetBy(dx: insetAmount, dy: insetAmount)
        guard insetRect.width > 0, insetRect.height > 0 else { return Path() }
        let maxRadius = min(insetRect.width, insetRect.height) * 0.5
        func adjusted(_ r: CGFloat) -> CGFloat {
            guard r > 0 else { return 0 }
            return min(maxRadius, max(0, r - insetAmount))
        }
        let clamped = RectangleCornerRadii(
            topLeading: adjusted(topLeading),
            bottomLeading: adjusted(bottomLeading),
            bottomTrailing: adjusted(bottomTrailing),
            topTrailing: adjusted(topTrailing)
        )
        return UnevenRoundedRectangle(cornerRadii: clamped, style: .continuous).path(in: insetRect)
    }
}

private struct CornerRadiiKey: Equatable {
    let topLeading: CGFloat
    let bottomLeading: CGFloat
    let bottomTrailing: CGFloat
    let topTrailing: CGFloat

    init(_ radii: RectangleCornerRadii) {
        self.topLeading = radii.topLeading
        self.bottomLeading = radii.bottomLeading
        self.bottomTrailing = radii.bottomTrailing
        self.topTrailing = radii.topTrailing
    }
}

// ============================================================================
// FloatingWindowShellView — 自由浮窗模式根外壳
//
// 职责：
//   - 在 SilentBarView（352×34pt 胶囊）与 ExpandedDrawerView（16pt 圆角 OLED 抽屉）间执行
//     顶边与水平锚点锁定的真卷帘过渡（零垂直居中跳变、零水平裁剪）
//   - 统一深色外观、DND 低干扰淡隐（有待审批或悬停时恢复 1.0）
//   - 阴影交由 FloatingWindowPanelController 原生 NSPanel.hasShadow 承接
//   - 禁用 .blur / .compositingGroup() / matchedGeometryEffect
// ============================================================================

struct FloatingWindowShellView: View {
    let store: PulseStore
    let metrics: NotchMetrics
    let shadeState: FloatingWindowShadeState
    let onToggleShade: () -> Void
    let onExpandFromBar: () -> Void
    let onCollapseToBar: () -> Void
    let onPressStarted: (() -> Void)?
    let onDragStarted: (() -> Void)?
    let onDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)?
    let onDragEnded: () -> Void
    let onSideStripHoverChanged: ((Bool) -> Void)?
    let onSideStripClickSlideOut: (() -> Void)?
    let onExpandWithWorkspace: ((String?) -> Void)?
    let dragLogicalRectProvider: (() -> CGRect?)?

    init(
        store: PulseStore,
        metrics: NotchMetrics,
        shadeState: FloatingWindowShadeState? = nil,
        onToggleShade: @escaping () -> Void,
        onExpandFromBar: @escaping () -> Void,
        onCollapseToBar: @escaping () -> Void,
        onPressStarted: (() -> Void)? = nil,
        onDragStarted: (() -> Void)? = nil,
        onDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)? = nil,
        onDragEnded: @escaping () -> Void,
        onSideStripHoverChanged: ((Bool) -> Void)? = nil,
        onSideStripClickSlideOut: (() -> Void)? = nil,
        onExpandWithWorkspace: ((String?) -> Void)? = nil,
        dragLogicalRectProvider: (() -> CGRect?)? = nil
    ) {
        self.store = store
        self.metrics = metrics
        self.shadeState = shadeState ?? FloatingWindowShadeState(isShadedTarget: store.isFloatingWindowShaded)
        self.onToggleShade = onToggleShade
        self.onExpandFromBar = onExpandFromBar
        self.onCollapseToBar = onCollapseToBar
        self.onPressStarted = onPressStarted
        self.onDragStarted = onDragStarted
        self.onDragMoved = onDragMoved
        self.onDragEnded = onDragEnded
        self.onSideStripHoverChanged = onSideStripHoverChanged
        self.onSideStripClickSlideOut = onSideStripClickSlideOut
        self.onExpandWithWorkspace = onExpandWithWorkspace
        self.dragLogicalRectProvider = dragLogicalRectProvider
    }

    struct CurtainContainerPlacement: Equatable {
        let alignment: Alignment
        let offsetX: CGFloat
        let offsetY: CGFloat
    }

    /// 卷帘过渡期间为外层容器推导锚定对齐方式与残余位移：
    /// - 右/左贴壁展开与收起时分别锚定 `.trailing` / `.leading`，横向 `offsetX` 恒为 0，从物理上杜绝壳体脱离屏边「飞出」；
    /// - 顶/底/垂直居中展开时同理锚定 `.top` / `.bottom` / `.center`，纵向 `offsetY` 恒为 0。
    static func curtainContainerPlacement(
        fullSize: CGSize,
        barRect: CGRect,
        expandedRect: CGRect,
        snapFrame: CGRect
    ) -> CurtainContainerPlacement {
        let rightPinned = fullSize.width > 0
            && abs(barRect.maxX - fullSize.width) <= 1.5
            && abs(expandedRect.maxX - fullSize.width) <= 1.5
        let leftPinned = barRect.minX <= 1.5 && expandedRect.minX <= 1.5

        let hAlign: HorizontalAlignment
        let rawOffsetX: CGFloat
        if rightPinned {
            hAlign = .trailing
            rawOffsetX = snapFrame.maxX - fullSize.width
        } else if leftPinned {
            hAlign = .leading
            rawOffsetX = snapFrame.minX
        } else {
            hAlign = .leading
            rawOffsetX = snapFrame.minX
        }

        let bottomPinned = fullSize.height > 0
            && abs(barRect.maxY - fullSize.height) <= 1.5
            && abs(expandedRect.maxY - fullSize.height) <= 1.5
        let topPinned = barRect.minY <= 1.5 && expandedRect.minY <= 1.5
        let centerVPinned = fullSize.height > 0
            && abs(barRect.midY - fullSize.height * 0.5) <= 1.5
            && abs(expandedRect.midY - fullSize.height * 0.5) <= 1.5

        let vAlign: VerticalAlignment
        let rawOffsetY: CGFloat
        if bottomPinned {
            vAlign = .bottom
            rawOffsetY = snapFrame.maxY - fullSize.height
        } else if topPinned {
            vAlign = .top
            rawOffsetY = snapFrame.minY
        } else if centerVPinned {
            vAlign = .center
            rawOffsetY = snapFrame.midY - fullSize.height * 0.5
        } else {
            vAlign = .top
            rawOffsetY = snapFrame.minY
        }

        return CurtainContainerPlacement(
            alignment: Alignment(horizontal: hAlign, vertical: vAlign),
            offsetX: abs(rawOffsetX) < 0.01 ? 0 : rawOffsetX,
            offsetY: abs(rawOffsetY) < 0.01 ? 0 : rawOffsetY
        )
    }

    static func cornerRadii(
        isShaded: Bool,
        dockedEdge: FloatingDockEdge,
        isSideStripCollapsed: Bool
    ) -> RectangleCornerRadii {
        guard isShaded else {
            let r = FloatingWindowGeometry.cornerRadiusExpanded
            switch dockedEdge {
            case .top:
                return RectangleCornerRadii(topLeading: 0, bottomLeading: r, bottomTrailing: r, topTrailing: 0)
            case .left:
                return RectangleCornerRadii(topLeading: 0, bottomLeading: 0, bottomTrailing: r, topTrailing: r)
            case .right:
                return RectangleCornerRadii(topLeading: r, bottomLeading: r, bottomTrailing: 0, topTrailing: 0)
            case .none, .bottom:
                return RectangleCornerRadii(topLeading: r, bottomLeading: r, bottomTrailing: r, topTrailing: r)
            }
        }

        if isSideStripCollapsed {
            let outer = FloatingWindowGeometry.sideStripOuterCornerRadius
            switch dockedEdge {
            case .left:
                return RectangleCornerRadii(topLeading: 0, bottomLeading: 0, bottomTrailing: outer, topTrailing: outer)
            case .right:
                return RectangleCornerRadii(topLeading: outer, bottomLeading: outer, bottomTrailing: 0, topTrailing: 0)
            default:
                return RectangleCornerRadii(topLeading: outer, bottomLeading: outer, bottomTrailing: outer, topTrailing: outer)
            }
        }

        let flat = FloatingWindowGeometry.dockedCornerFlatRadius
        let bar = FloatingWindowGeometry.cornerRadiusBar
        switch dockedEdge {
        case .none:
            return RectangleCornerRadii(topLeading: bar, bottomLeading: bar, bottomTrailing: bar, topTrailing: bar)
        case .top:
            return RectangleCornerRadii(topLeading: 0, bottomLeading: 16, bottomTrailing: 16, topTrailing: 0)
        case .bottom:
            return RectangleCornerRadii(topLeading: 16, bottomLeading: flat, bottomTrailing: flat, topTrailing: 16)
        case .left:
            return RectangleCornerRadii(topLeading: flat, bottomLeading: flat, bottomTrailing: bar, topTrailing: bar)
        case .right:
            return RectangleCornerRadii(topLeading: bar, bottomLeading: bar, bottomTrailing: flat, topTrailing: flat)
        }
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var opticalGazeTracker = OpticalEyesGazeTracker()
    @State private var isHovered = false

    private var hasAlivePendingApproval: Bool {
        store.pendingInteractions.contains { !$0.isExpired() }
    }

    private var showsApprovalPill: Bool {
        hasAlivePendingApproval && !store.autoExpandOnApproval
    }

    private var isDndDimmed: Bool {
        store.isDoNotDisturbEnabled && !isHovered && !hasAlivePendingApproval
    }

    private var isSideStripActive: Bool {
        shadeState.isShadedTarget && shadeState.isSideStripCollapsed && !shadeState.isTransitioning
    }

    private var isCurtainViewportActive: Bool {
        shadeState.isTransitioning
            && shadeState.curtainBarLocalRect.width > 0
            && shadeState.curtainExpandedLocalRect.width > 0
    }

    private var isHeightMorphViewportActive: Bool {
        !shadeState.isTransitioning
            && !shadeState.isShadedTarget
            && shadeState.isHeightMorphing
            && shadeState.heightMorphStartLocalRect.width > 0
            && shadeState.heightMorphTargetLocalRect.width > 0
    }

    private var effectiveVisualDockedEdge: FloatingDockEdge {
        if shadeState.magneticPreviewLocked && shadeState.magneticPreviewEdge.isDocked {
            return shadeState.magneticPreviewEdge
        }
        return shadeState.dockedEdge
    }

    private var effectiveCornerRadii: RectangleCornerRadii {
        Self.cornerRadii(
            isShaded: shadeState.isShadedTarget,
            dockedEdge: effectiveVisualDockedEdge,
            isSideStripCollapsed: shadeState.isSideStripCollapsed && !shadeState.isTransitioning
        )
    }

    private var effectiveCornerRadiiKey: CornerRadiiKey {
        CornerRadiiKey(effectiveCornerRadii)
    }

    private var shellShape: AnimatableUnevenRoundedRect {
        AnimatableUnevenRoundedRect(radii: effectiveCornerRadii)
    }

    private var shellBorderColor: Color {
        if shadeState.isShadedTarget {
            if showsApprovalPill {
                return PulsePalette.amber.opacity(0.45)
            }
            if CollapsedStatusSnapshot.resolve(for: store).isAlerting {
                return PulsePalette.coral.opacity(0.38)
            }
            if isHovered {
                return Color(agentPulseHex: 0xE2EAF8).opacity(0.14)
            }
        }
        return PulsePalette.silkShellBorder
    }

    private var rotorAccentColor: Color {
        FloatingWindowPanelController.resolvedMagneticAccentColor(
            for: CollapsedStatusSnapshot.resolve(for: store)
        )
    }

    var body: some View {
        let barRadii = Self.cornerRadii(
            isShaded: true,
            dockedEdge: effectiveVisualDockedEdge,
            isSideStripCollapsed: shadeState.isSideStripCurtain
        )
        let expandedRadii = Self.cornerRadii(
            isShaded: false,
            dockedEdge: effectiveVisualDockedEdge,
            isSideStripCollapsed: false
        )

        GeometryReader { proxy in
            let fullRect = CGRect(origin: .zero, size: proxy.size)
            let activeCurtain = isCurtainViewportActive
            let activeHeightMorph = isHeightMorphViewportActive
            let resolvedBarRect = activeCurtain ? shadeState.curtainBarLocalRect : fullRect
            let resolvedExpandedRect = activeCurtain ? shadeState.curtainExpandedLocalRect : fullRect
            let resolvedDrawerSize: CGSize = if activeCurtain {
                shadeState.curtainExpandedLocalRect.size
            } else if activeHeightMorph {
                shadeState.heightMorphTargetLocalRect.size
            } else {
                CGSize(width: FloatingWindowGeometry.expandedWidth, height: proxy.size.height)
            }

            ZStack(alignment: .topLeading) {
                // 单一不变视图槽位：收起首帧与展开末帧绝不销毁重建 ExpandedDrawerView 与 Metal 眼眸
                if !shadeState.isShadedTarget || shadeState.isTransitioning {
                    expandedDrawerContent
                        .frame(
                            width: resolvedDrawerSize.width,
                            height: (activeCurtain || activeHeightMorph) ? resolvedDrawerSize.height : nil,
                            alignment: .top
                        )
                        .frame(
                            maxHeight: (activeCurtain || activeHeightMorph) ? nil : .infinity,
                            alignment: .top
                        )
                        .modifier(
                            WindowShadeDrawerRollModifier(
                                progress: shadeState.curtainProgress,
                                isTransitioning: activeCurtain,
                                barRect: resolvedBarRect,
                                expandedRect: resolvedExpandedRect,
                                isCollapsing: shadeState.isCollapsingCurtain,
                                isSideStripCurtain: shadeState.isSideStripCurtain,
                                dockedEdge: effectiveVisualDockedEdge
                            )
                        )
                        .allowsHitTesting(!shadeState.isShadedTarget && !shadeState.isTransitioning)
                }

                if isSideStripActive || (activeCurtain && shadeState.isSideStripCurtain) {
                    SideDockedMagneticStripView(
                        store: store,
                        dockedEdge: effectiveVisualDockedEdge,
                        onExpand: onExpandFromBar,
                        onSlideOut: {
                            if let onSideStripClickSlideOut {
                                onSideStripClickSlideOut()
                            } else {
                                onSideStripHoverChanged?(true)
                            }
                        },
                        onPressStarted: onPressStarted,
                        onDragStarted: onDragStarted,
                        onDragMoved: onDragMoved,
                        onDragEnded: onDragEnded,
                        drawsChrome: !activeCurtain
                    )
                    .modifier(
                        WindowShadeSideStripRollModifier(
                            progress: shadeState.curtainProgress,
                            isTransitioning: activeCurtain,
                            barRect: resolvedBarRect,
                            expandedRect: resolvedExpandedRect,
                            isCollapsing: shadeState.isCollapsingCurtain,
                            dockedEdge: effectiveVisualDockedEdge
                        )
                    )
                    .allowsHitTesting(isSideStripActive)
                } else if shadeState.isShadedTarget || shadeState.isTransitioning {
                    silentBarContent
                        .modifier(
                            WindowShadeBarRollModifier(
                                progress: shadeState.curtainProgress,
                                isTransitioning: activeCurtain,
                                barRect: resolvedBarRect,
                                expandedRect: resolvedExpandedRect,
                                isCollapsing: shadeState.isCollapsingCurtain
                            )
                        )
                        .allowsHitTesting(shadeState.isShadedTarget && !shadeState.isTransitioning)
                }
            }
            .modifier(
                WindowShadeCurtainFrameModifier(
                    progress: shadeState.curtainProgress,
                    isTransitioning: activeCurtain,
                    isHeightMorphing: activeHeightMorph,
                    heightMorphProgress: shadeState.heightMorphProgress,
                    heightMorphStartRect: activeHeightMorph ? shadeState.heightMorphStartLocalRect : fullRect,
                    heightMorphTargetRect: activeHeightMorph ? shadeState.heightMorphTargetLocalRect : fullRect,
                    fullSize: proxy.size,
                    barRect: resolvedBarRect,
                    expandedRect: resolvedExpandedRect,
                    isCollapsing: shadeState.isCollapsingCurtain,
                    barRadii: barRadii,
                    expandedRadii: expandedRadii,
                    settledRadii: effectiveCornerRadii,
                    settledRadiiKey: effectiveCornerRadiiKey,
                    reduceMotion: reduceMotion,
                    borderColor: shellBorderColor,
                    isSideStripActive: isSideStripActive,
                    magneticPreviewEdge: shadeState.magneticPreviewEdge,
                    dockedEdge: shadeState.dockedEdge,
                    magneticPreviewIntensity: shadeState.magneticPreviewIntensity,
                    magneticPreviewLocked: shadeState.magneticPreviewLocked,
                    magneticLatchPulseGeneration: shadeState.magneticLatchPulseGeneration,
                    rotorAccentColor: rotorAccentColor,
                    fallbackToast: {
                        if !shadeState.isShadedTarget && !shadeState.isTransitioning {
                            fallbackToastOverlay
                        }
                    }
                )
            )
            .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topLeading)
        }
        .opacity(isDndDimmed ? 0.35 : 1.0)
        .onHover { hovering in
            guard !shadeState.isUserDragging else { return }
            isHovered = hovering
            onSideStripHoverChanged?(hovering)
        }
        .animation((reduceMotion || shadeState.isUserDragging) ? nil : NotchMotion.hover, value: isHovered)
        .animation((reduceMotion || shadeState.isUserDragging) ? nil : NotchMotion.hover, value: isDndDimmed)
        .opticalEyesGazeScope(
            tracker: opticalGazeTracker,
            enabled: store.opticalEyesGazeEnabled && !shadeState.isShadedTarget && !shadeState.isTransitioning && !shadeState.isUserDragging
        )
        .environment(\.vigilOpticalEyeEngine, store.opticalEyeRenderEngine)
        .environment(\.vigilOpticalEyeFallbackArchetype, store.opticalEyeFallbackArchetype)
        .environment(\.vigilOpticalEyesGazeEnabled, store.opticalEyesGazeEnabled)
        .environment(\.vigilOpticalEyesGazeTracker, opticalGazeTracker)
        .environment(\.vigilFloatingDragLogicalRectProvider, dragLogicalRectProvider)
        .environment(\.colorScheme, .dark)
    }

    private var expandedDrawerContent: some View {
        ExpandedDrawerView(
            store: store,
            metrics: metrics,
            onCollapse: onCollapseToBar,
            topInsetOverride: 14,
            horizontalEarInset: 0,
            titleBarDragEnabled: true,
            onTitleBarDoubleClick: onCollapseToBar,
            onTitleBarPressStarted: onPressStarted,
            onTitleBarDragStarted: onDragStarted,
            onTitleBarDragMoved: onDragMoved,
            onTitleBarDragEnded: onDragEnded
        )
    }

    private var silentBarContent: some View {
        SilentBarView(
            store: store,
            onExpand: onExpandFromBar,
            dockedEdge: effectiveVisualDockedEdge,
            onPressStarted: onPressStarted,
            onDragStarted: onDragStarted,
            onDragMoved: onDragMoved,
            onDragEnded: onDragEnded,
            drawsChrome: false,
            isActiveSurface: shadeState.isPanelVisible && shadeState.isShadedTarget && !shadeState.isTransitioning,
            isDragging: shadeState.isUserDragging,
            onExpandWithWorkspace: onExpandWithWorkspace
        )
    }

    @ViewBuilder
    private var fallbackToastOverlay: some View {
        // ExpandedDrawerView 已在 store.isExpanded == true 时渲染 toastLayer；
        // 仅在浮窗控制器未置 isExpanded 时补齐同一视觉样式，避免重复叠层。
        if !store.isExpanded, let message = store.toastMessage, !message.isEmpty {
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

// ============================================================================
// 120Hz GPU 机械卷帘门 AnimatableModifier 组（不重建子树、零逐帧 resize）
// ============================================================================

private struct WindowShadeDrawerRollModifier: ViewModifier, Animatable {
    var progress: CGFloat
    let isTransitioning: Bool
    let barRect: CGRect
    let expandedRect: CGRect
    let isCollapsing: Bool
    let isSideStripCurtain: Bool
    let dockedEdge: FloatingDockEdge

    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    private var isBottomAnchored: Bool {
        !isSideStripCurtain
            && barRect.minY > expandedRect.minY + 1
            && barRect.maxY >= expandedRect.maxY - 1
    }

    private var scaleAnchor: UnitPoint {
        if isSideStripCurtain {
            switch dockedEdge {
            case .right: return .trailing
            case .left: return .leading
            default: return .top
            }
        }
        return isBottomAnchored ? .bottom : .top
    }

    func body(content: Content) -> some View {
        if isTransitioning {
            let snap = FloatingWindowGeometry.curtainSnapshot(
                barRect: barRect,
                expandedRect: expandedRect,
                progress: progress,
                isCollapsing: isCollapsing
            )
            let p = snap.heightProgress
            // 与灵动岛 NotchRootView 同源：收起干脆快速淡出防挤压，展开随壳体丝滑浮现
            let drawerOpacity: Double = isCollapsing
                ? min(1.0, max(0.0, Double((p - 0.55) / 0.45)))
                : min(1.0, max(0.0, Double((p - 0.14) / 0.64)))
            let offsetX = expandedRect.minX - snap.frame.minX
            let offsetY: CGFloat = isSideStripCurtain
                ? (expandedRect.minY - snap.frame.minY) * 0.35
                : (isBottomAnchored ? (1.0 - p) * 6.0 : -(1.0 - p) * 6.0)
            let scale = 0.988 + 0.012 * p
            content
                .scaleEffect(scale, anchor: scaleAnchor)
                .offset(x: offsetX, y: offsetY)
                .opacity(drawerOpacity)
                .transaction { $0.animation = nil }
        } else {
            content
        }
    }
}

private struct WindowShadeSideStripRollModifier: ViewModifier, Animatable {
    var progress: CGFloat
    let isTransitioning: Bool
    let barRect: CGRect
    let expandedRect: CGRect
    let isCollapsing: Bool
    let dockedEdge: FloatingDockEdge

    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func body(content: Content) -> some View {
        if isTransitioning {
            let snap = FloatingWindowGeometry.curtainSnapshot(
                barRect: barRect,
                expandedRect: expandedRect,
                progress: progress,
                isCollapsing: isCollapsing
            )
            let p = snap.heightProgress
            let stripOpacity: Double = isCollapsing
                ? max(0.0, min(1.0, Double((0.42 - p) / 0.42)))
                : max(0.0, min(1.0, Double(1.0 - p / 0.28)))
            let alignment: Alignment = (dockedEdge == .right) ? .trailing : .leading
            content
                .frame(width: snap.frame.width, height: snap.frame.height, alignment: alignment)
                .opacity(stripOpacity)
                .transaction { $0.animation = nil }
        } else {
            content
        }
    }
}

private struct WindowShadeBarRollModifier: ViewModifier, Animatable {
    var progress: CGFloat
    let isTransitioning: Bool
    let barRect: CGRect
    let expandedRect: CGRect
    let isCollapsing: Bool

    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func body(content: Content) -> some View {
        if isTransitioning {
            let snap = FloatingWindowGeometry.curtainSnapshot(
                barRect: barRect,
                expandedRect: expandedRect,
                progress: progress,
                isCollapsing: isCollapsing
            )
            let p = snap.heightProgress
            let barOpacity: Double = isCollapsing
                ? max(0.0, min(1.0, Double((0.45 - p) / 0.45)))
                : max(0.0, min(1.0, Double(1.0 - p / 0.35)))
            let isBottomAnchored = barRect.minY > expandedRect.minY + 1
                && barRect.maxY >= expandedRect.maxY - 1
            let barOffsetY: CGFloat = isBottomAnchored
                ? max(0, snap.frame.height - FloatingWindowGeometry.silentBarHeight)
                : 0
            content
                .frame(width: snap.frame.width, height: FloatingWindowGeometry.silentBarHeight, alignment: .top)
                .offset(y: barOffsetY)
                .opacity(barOpacity)
                .transaction { $0.animation = nil }
        } else {
            content
                .frame(maxWidth: .infinity, alignment: .top)
        }
    }
}

private struct WindowShadeCurtainFrameModifier<Toast: View>: ViewModifier, Animatable {
    var progress: CGFloat
    let isTransitioning: Bool
    let isHeightMorphing: Bool
    var heightMorphProgress: CGFloat
    let heightMorphStartRect: CGRect
    let heightMorphTargetRect: CGRect
    let fullSize: CGSize
    let barRect: CGRect
    let expandedRect: CGRect
    let isCollapsing: Bool
    let barRadii: RectangleCornerRadii
    let expandedRadii: RectangleCornerRadii
    let settledRadii: RectangleCornerRadii
    let settledRadiiKey: CornerRadiiKey
    let reduceMotion: Bool
    let borderColor: Color
    let isSideStripActive: Bool
    let magneticPreviewEdge: FloatingDockEdge
    let dockedEdge: FloatingDockEdge
    let magneticPreviewIntensity: CGFloat
    let magneticPreviewLocked: Bool
    let magneticLatchPulseGeneration: UInt64
    let rotorAccentColor: Color
    @ViewBuilder let fallbackToast: () -> Toast

    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(progress, heightMorphProgress) }
        set {
            progress = newValue.first
            heightMorphProgress = newValue.second
        }
    }

    private static func interpolateRadii(
        from bar: RectangleCornerRadii,
        to expanded: RectangleCornerRadii,
        t: CGFloat
    ) -> RectangleCornerRadii {
        let k = min(1, max(0, t))
        return RectangleCornerRadii(
            topLeading: bar.topLeading + (expanded.topLeading - bar.topLeading) * k,
            bottomLeading: bar.bottomLeading + (expanded.bottomLeading - bar.bottomLeading) * k,
            bottomTrailing: bar.bottomTrailing + (expanded.bottomTrailing - bar.bottomTrailing) * k,
            topTrailing: bar.topTrailing + (expanded.topTrailing - bar.topTrailing) * k
        )
    }

    func body(content: Content) -> some View {
        let activeMorph = isTransitioning || isHeightMorphing
        let snap: FloatingWindowGeometry.FloatingCurtainSnapshot? = if isTransitioning {
            FloatingWindowGeometry.curtainSnapshot(
                barRect: barRect,
                expandedRect: expandedRect,
                progress: progress,
                isCollapsing: isCollapsing
            )
        } else if isHeightMorphing {
            FloatingWindowGeometry.curtainSnapshot(
                barRect: heightMorphStartRect,
                expandedRect: heightMorphTargetRect,
                progress: heightMorphProgress,
                isCollapsing: false
            )
        } else {
            nil
        }

        let frameWidth = snap?.frame.width ?? fullSize.width
        let frameHeight = snap?.frame.height ?? fullSize.height
        let placement: FloatingWindowShellView.CurtainContainerPlacement = snap.map {
            FloatingWindowShellView.curtainContainerPlacement(
                fullSize: fullSize,
                barRect: isTransitioning ? barRect : heightMorphStartRect,
                expandedRect: isTransitioning ? expandedRect : heightMorphTargetRect,
                snapFrame: $0.frame
            )
        } ?? FloatingWindowShellView.CurtainContainerPlacement(
            alignment: .topLeading,
            offsetX: 0,
            offsetY: 0
        )

        let activeRadii = isTransitioning
            ? snap.map { Self.interpolateRadii(from: barRadii, to: expandedRadii, t: $0.heightProgress) } ?? settledRadii
            : settledRadii
        let shape = AnimatableUnevenRoundedRect(radii: activeRadii)

        ZStack(alignment: .topLeading) {
            // 单次硬件抗锯齿实心黑底（不对黑底做二次 .clipShape，消除圆弧边缘阶梯毛边）
            shape.fill(PulsePalette.island)

            content
                .frame(width: frameWidth, height: frameHeight, alignment: .topLeading)
                .clipShape(shape)

            if !activeMorph {
                MagneticRotorEdgeOverlay(
                    edge: magneticPreviewEdge,
                    dockedEdge: dockedEdge,
                    intensity: magneticPreviewIntensity,
                    isLocked: magneticPreviewLocked,
                    latchPulseGeneration: magneticLatchPulseGeneration,
                    accentColor: rotorAccentColor
                )
                .clipShape(shape)
                .allowsHitTesting(false)
            }

            // 严格向内绘制 1pt 描边（strokeBorder），0px 溢出胶囊外缘，白底零毛边
            if !isSideStripActive || isTransitioning {
                shape
                    .strokeBorder(borderColor, lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
        .frame(width: frameWidth, height: frameHeight, alignment: .topLeading)
        .animation(
            (reduceMotion || activeMorph) ? nil : .spring(response: 0.24, dampingFraction: 0.80),
            value: settledRadiiKey
        )
        .overlay(alignment: .bottom) {
            fallbackToast()
        }
        .offset(x: placement.offsetX, y: placement.offsetY)
        .frame(width: fullSize.width, height: fullSize.height, alignment: placement.alignment)
        .transaction { tx in
            // 过渡态与展开高度形变由外层 Animatable 唯一驱动单根 120Hz GPU 弹簧，阻断子视图二次叠加动画导致相位撕裂或掉帧
            if activeMorph {
                tx.animation = nil
            }
        }
    }
}

// ============================================================================
// MagneticRotorEdgeOverlay — 浮窗转子边电磁耦合微光（零裸定时驱动）
// ============================================================================

private struct MagneticRotorEdgeOverlay: View {
    let edge: FloatingDockEdge
    let dockedEdge: FloatingDockEdge
    let intensity: CGFloat
    let isLocked: Bool
    let latchPulseGeneration: UInt64
    let accentColor: Color

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var latchPulseProgress: CGFloat = 0
    @State private var lastPulseGeneration: UInt64 = 0

    var body: some View {
        MagneticRotorEdgeCanvas(
            previewEdge: edge,
            dockedEdge: dockedEdge,
            intensity: min(1, max(0, intensity)),
            lockedProgress: isLocked ? 1 : 0,
            latchPulseProgress: latchPulseProgress,
            accentColor: accentColor
        )
        .allowsHitTesting(false)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.08), value: intensity)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isLocked)
        .onChange(of: latchPulseGeneration) { _, newValue in
            guard newValue != 0, newValue != lastPulseGeneration else { return }
            lastPulseGeneration = newValue
            guard !reduceMotion else {
                latchPulseProgress = 0
                return
            }
            let needsResetTick = latchPulseProgress > 0.001
            if needsResetTick {
                var resetTx = Transaction()
                resetTx.disablesAnimations = true
                withTransaction(resetTx) {
                    latchPulseProgress = 0
                }
                DispatchQueue.main.async {
                    guard lastPulseGeneration == newValue else { return }
                    withAnimation(.easeOut(duration: 0.18)) {
                        latchPulseProgress = 1
                    }
                }
            } else {
                withAnimation(.easeOut(duration: 0.18)) {
                    latchPulseProgress = 1
                }
            }
        }
    }
}

private struct MagneticRotorEdgeCanvas: View, Animatable {
    let previewEdge: FloatingDockEdge
    let dockedEdge: FloatingDockEdge
    var intensity: CGFloat
    var lockedProgress: CGFloat
    var latchPulseProgress: CGFloat
    let accentColor: Color

    private static let iceWhite = Color(agentPulseHex: 0xEAF4FF)

    var animatableData: AnimatablePair<CGFloat, AnimatablePair<CGFloat, CGFloat>> {
        get {
            AnimatablePair(intensity, AnimatablePair(lockedProgress, latchPulseProgress))
        }
        set {
            intensity = newValue.first
            lockedProgress = newValue.second.first
            latchPulseProgress = newValue.second.second
        }
    }

    var body: some View {
        Canvas(opaque: false, colorMode: .nonLinear, rendersAsynchronously: false) { context, size in
            let clampedPulse = min(1, max(0, latchPulseProgress))
            let flashOpacity: CGFloat = (clampedPulse > 0.001 && clampedPulse < 0.999)
                ? (1 - clampedPulse) * (1 - clampedPulse)
                : 0
            let edge: FloatingDockEdge = previewEdge != .none
                ? previewEdge
                : (flashOpacity > 0.005 ? dockedEdge : .none)
            guard edge != .none else { return }
            let baseStrength = min(1, max(0, max(intensity, flashOpacity * 0.9)))
            guard baseStrength > 0.005 else { return }

            let axisLength = edge.isHorizontalEdge ? size.width : size.height
            let halfSpan = max(12, axisLength * 0.44)
            let centerAlong = axisLength * 0.5

            func point(along offset: CGFloat, inset: CGFloat) -> CGPoint {
                switch edge {
                case .top:
                    return CGPoint(x: centerAlong + offset, y: inset)
                case .bottom:
                    return CGPoint(x: centerAlong + offset, y: size.height - inset)
                case .left:
                    return CGPoint(x: inset, y: centerAlong + offset)
                case .right:
                    return CGPoint(x: size.width - inset, y: centerAlong + offset)
                case .none:
                    return .zero
                }
            }

            let start = point(along: -halfSpan, inset: 1.0)
            let end = point(along: halfSpan, inset: 1.0)

            // 3pt 低透明副光
            let haloGradient = Gradient(stops: [
                .init(color: accentColor.opacity(0), location: 0.0),
                .init(color: accentColor.opacity(0.24 * baseStrength), location: 0.25),
                .init(color: accentColor.opacity(0.32 * baseStrength), location: 0.5),
                .init(color: accentColor.opacity(0.24 * baseStrength), location: 0.75),
                .init(color: accentColor.opacity(0), location: 1.0),
            ])
            var haloPath = Path()
            haloPath.move(to: start)
            haloPath.addLine(to: end)
            context.stroke(
                haloPath,
                with: .linearGradient(haloGradient, startPoint: start, endPoint: end),
                style: StrokeStyle(lineWidth: 3.0, lineCap: .round)
            )

            // 1.5pt 丝光主线
            let silkAlpha = min(1, baseStrength * (0.62 + 0.34 * lockedProgress + 0.38 * flashOpacity))
            let silkGradient = Gradient(stops: [
                .init(color: accentColor.opacity(0), location: 0.0),
                .init(color: accentColor.opacity(0.48 * silkAlpha), location: 0.22),
                .init(color: Self.iceWhite.opacity(0.95 * silkAlpha), location: 0.5),
                .init(color: accentColor.opacity(0.48 * silkAlpha), location: 0.78),
                .init(color: accentColor.opacity(0), location: 1.0),
            ])
            context.stroke(
                haloPath,
                with: .linearGradient(silkGradient, startPoint: start, endPoint: end),
                style: StrokeStyle(lineWidth: 1.5, lineCap: .round)
            )

            // 锁定态或闭合闪光时中心亮起短高光核心
            let coreStrength = min(1, max(lockedProgress, flashOpacity))
            if coreStrength > 0.02 {
                let coreLength: CGFloat = min(halfSpan * 1.2, 26 + 10 * flashOpacity)
                let thickness: CGFloat = 2.0
                let p = point(along: 0, inset: 1.0)
                let rect: CGRect
                if edge.isHorizontalEdge {
                    rect = CGRect(x: p.x - coreLength * 0.5, y: p.y - thickness * 0.5, width: coreLength, height: thickness)
                } else {
                    rect = CGRect(x: p.x - thickness * 0.5, y: p.y - coreLength * 0.5, width: thickness, height: coreLength)
                }
                context.fill(
                    Path(roundedRect: rect, cornerRadius: 1, style: .continuous),
                    with: .color(Self.iceWhite.opacity(0.92 * coreStrength))
                )
            }
        }
    }
}
