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
    var horizontalAnchor: HorizontalAlignment = .leading

    init(
        isShadedTarget: Bool,
        isTransitioning: Bool = false,
        horizontalAnchor: HorizontalAlignment = .leading
    ) {
        self.isShadedTarget = isShadedTarget
        self.isTransitioning = isTransitioning
        self.horizontalAnchor = horizontalAnchor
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
    let onDragStarted: (() -> Void)?
    let onDragEnded: () -> Void

    init(
        store: PulseStore,
        metrics: NotchMetrics,
        shadeState: FloatingWindowShadeState? = nil,
        onToggleShade: @escaping () -> Void,
        onExpandFromBar: @escaping () -> Void,
        onCollapseToBar: @escaping () -> Void,
        onDragStarted: (() -> Void)? = nil,
        onDragEnded: @escaping () -> Void
    ) {
        self.store = store
        self.metrics = metrics
        self.shadeState = shadeState ?? FloatingWindowShadeState(isShadedTarget: store.isFloatingWindowShaded)
        self.onToggleShade = onToggleShade
        self.onExpandFromBar = onExpandFromBar
        self.onCollapseToBar = onCollapseToBar
        self.onDragStarted = onDragStarted
        self.onDragEnded = onDragEnded
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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

    private var shellShape: RoundedRectangle {
        RoundedRectangle(
            cornerRadius: shadeState.isShadedTarget
                ? FloatingWindowGeometry.cornerRadiusBar
                : FloatingWindowGeometry.cornerRadiusExpanded,
            style: .continuous
        )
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

    var body: some View {
        shellContent
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(shellShape.fill(PulsePalette.island))
            .clipShape(shellShape)
            .overlay {
                shellShape
                    .stroke(shellBorderColor, lineWidth: 1)
                    .allowsHitTesting(false)
            }
            .overlay(alignment: .bottom) {
                if !shadeState.isShadedTarget {
                    fallbackToastOverlay
                }
            }
            .opacity(isDndDimmed ? 0.35 : 1.0)
            .onHover { hovering in
                isHovered = hovering
            }
            .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
            .animation(reduceMotion ? nil : NotchMotion.hover, value: isDndDimmed)
            .environment(\.colorScheme, .dark)
    }

    private var shellContent: some View {
        Color.clear
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
            .overlay(alignment: Alignment(horizontal: shadeState.horizontalAnchor, vertical: .top)) {
                if !shadeState.isShadedTarget || shadeState.isTransitioning {
                    ExpandedDrawerView(
                        store: store,
                        metrics: metrics,
                        onCollapse: onCollapseToBar,
                        topInsetOverride: 6,
                        horizontalEarInset: 0,
                        titleBarDragEnabled: true,
                        onTitleBarDoubleClick: onCollapseToBar,
                        onTitleBarDragStarted: onDragStarted,
                        onTitleBarDragEnded: onDragEnded
                    )
                    .frame(width: FloatingWindowGeometry.expandedWidth, alignment: .top)
                    .opacity(shadeState.isShadedTarget ? 0 : 1)
                    .allowsHitTesting(!shadeState.isShadedTarget)
                    .animation(
                        reduceMotion ? nil : .easeOut(duration: shadeState.isShadedTarget ? 0.11 : 0.16),
                        value: shadeState.isShadedTarget
                    )
                }
            }
            .overlay(alignment: .top) {
                if shadeState.isShadedTarget || shadeState.isTransitioning {
                    SilentBarView(
                        store: store,
                        onExpand: onExpandFromBar,
                        onDragStarted: onDragStarted,
                        onDragEnded: onDragEnded,
                        drawsChrome: false
                    )
                    .frame(maxWidth: .infinity, alignment: .top)
                    .opacity(shadeState.isShadedTarget ? 1 : 0)
                    .allowsHitTesting(shadeState.isShadedTarget)
                    .animation(
                        reduceMotion ? nil : .easeInOut(duration: shadeState.isShadedTarget ? 0.12 : 0.08),
                        value: shadeState.isShadedTarget
                    )
                }
            }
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
