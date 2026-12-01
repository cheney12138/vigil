import AppKit

// MARK: - Metrics

/// 刘海几何度量：把「某块屏幕长什么样」压缩成窗口层唯一需要的一组数字。
/// 纯数值结构，`Sendable`，便于在 SwiftUI / AppKit 之间自由传递。
public struct NotchMetrics: Equatable, Sendable {
    /// 目标屏幕的完整坐标系（AppKit bottom-left 原点）。
    public let screenFrame: CGRect
    /// 是否为真刘海屏（内置摄像头housing）。外接屏恒为 false，退化为顶部居中胶囊。
    public let hasNotch: Bool
    /// 刘海开口宽度（无刘海屏为退化宽度）。
    public let notchWidth: CGFloat
    /// 刘海高度 = safeAreaInsets.top（无刘海屏为退化高度）。
    public let notchHeight: CGFloat
    /// 折叠态尺寸：贴合刘海 + 左右自然延伸的耳翼。
    public let collapsedSize: CGSize
    /// 展开态尺寸：完整阶段故事线抽屉。
    public let expandedSize: CGSize

    public init(
        screenFrame: CGRect,
        hasNotch: Bool,
        notchWidth: CGFloat,
        notchHeight: CGFloat,
        collapsedSize: CGSize,
        expandedSize: CGSize
    ) {
        self.screenFrame = screenFrame
        self.hasNotch = hasNotch
        self.notchWidth = notchWidth
        self.notchHeight = notchHeight
        self.collapsedSize = collapsedSize
        self.expandedSize = expandedSize
    }
}

// MARK: - Geometry

/// 刘海探测 + 面板矩形计算。
///
/// 只在主线程使用（`NSScreen` 相关 API 全部主线程隔离）。
@MainActor
public enum NotchGeometry {

    // MARK: Layout constants

    /// 展开态尺寸：610 × 540，顶部严丝合缝贴齐屏幕 `maxY`。
    public static let expandedSize = CGSize(width: 610, height: 540)
    /// 展开态高度下限：单卡紧凑态也能紧贴内容底部，不留多余纯黑空洞。
    public static let minExpandedHeight: CGFloat = 196
    /// 展开态高度上限：多轮长会话到顶就内部滚动，不再继续侵占屏幕。
    public static let maxExpandedHeight: CGFloat = 540
    /// 无刘海屏退化宽度。
    public static let fallbackNotchWidth: CGFloat = 180
    /// 无刘海屏 / 刘海高度下限。
    public static let fallbackNotchHeight: CGFloat = 32
    /// 折叠态在刘海两侧各延伸的极简耳翼总宽（左 54 + 右 54）：
    /// 只放「状态灯 + 跳跃 Logo」（右侧仅多并发/异常时露迷你角标），绝不把刘海拉成宽黑长条。
    public static let collapsedEarWidth: CGFloat = 108
    /// 无刘海外接屏的极简药丸最小宽度（状态点 + 跳跃 Logo + 可选并发角标）。
    public static let minimumCollapsedWidth: CGFloat = 96
    /// 展开态窗口在「左 / 右 / 下」三侧额外预留的阴影呼吸区（顶部严格 0pt 贴屏幕 maxY）。
    /// 没有这块呼吸区，`.shadow` 会被紧贴岛体的 NSPanel 边界硬裁，露出一圈半透明矩形灰边。
    /// 18pt 是「影子能衰减到 0」与「不浪费屏幕热区」的平衡点。
    public static let shadowMargin: CGFloat = 18

    /// 折叠态主动告警胶囊向下多预留的高度（28pt 胶囊 + 4pt 呼吸）。
    public static let alertBannerHeight: CGFloat = 32
    /// 告警胶囊出现时折叠态面板的最小宽度（避免长报错被剪成一串省略号）。
    public static let alertBannerMinWidth: CGFloat = 340

    // MARK: Screen selection

    /// 返回当前鼠标指针所在的屏幕（`NSEvent.mouseLocation` 无需任何辅助功能权限）。
    public static func screenContainingMouse() -> NSScreen? {
        let mouseLocation = NSEvent.mouseLocation
        return NSScreen.screens.first(where: { $0.frame.contains(mouseLocation) })
    }

    /// 优先跟随鼠标当前所在的屏幕；找不到时退回焦点屏（`NSScreen.main`）或内置刘海屏。
    public static func preferredScreen() -> NSScreen? {
        if let mouseScreen = screenContainingMouse() {
            return mouseScreen
        }
        if let main = NSScreen.main {
            return main
        }
        if let notched = NSScreen.screens.first(where: { hasCameraHousing($0) }) {
            return notched
        }
        return NSScreen.screens.first
    }

    /// 真刘海判定：左右辅助区之间存在缺口，或顶部安全区被摄像头 housing 顶下来。
    public static func hasCameraHousing(_ screen: NSScreen) -> Bool {
        if let left = screen.auxiliaryTopLeftArea,
           let right = screen.auxiliaryTopRightArea,
           right.minX - left.maxX > 1 {
            return true
        }
        return screen.safeAreaInsets.top > 0.5
    }

    /// 探测当前机器内建刘海屏的参考尺寸（若已连接），用于让外接屏保持完全一致的折叠尺寸。
    private static func referenceNotchDimensions() -> (width: CGFloat, height: CGFloat) {
        guard let notched = NSScreen.screens.first(where: { hasCameraHousing($0) }) else {
            return (fallbackNotchWidth, fallbackNotchHeight)
        }
        let height = max(notched.safeAreaInsets.top, fallbackNotchHeight)
        let width: CGFloat
        if let left = notched.auxiliaryTopLeftArea,
           let right = notched.auxiliaryTopRightArea {
            let gapWidth = notched.frame.width - left.width - right.width
            width = max(fallbackNotchWidth, gapWidth)
        } else {
            width = fallbackNotchWidth
        }
        return (width, height)
    }

    // MARK: Metrics

    public static func metrics(for screen: NSScreen?) -> NotchMetrics {
        let resolved = screen ?? NSScreen.main
        let screenFrame = resolved?.frame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)

        let hasNotch: Bool
        let notchWidth: CGFloat
        let notchHeight: CGFloat

        if let resolved, hasCameraHousing(resolved) {
            hasNotch = true
            notchHeight = max(resolved.safeAreaInsets.top, fallbackNotchHeight)
            if let left = resolved.auxiliaryTopLeftArea,
               let right = resolved.auxiliaryTopRightArea {
                // 缺口宽度 = 全宽 - 左侧未用区 - 右侧未用区
                let gapWidth = resolved.frame.width - left.width - right.width
                notchWidth = max(fallbackNotchWidth, gapWidth)
            } else {
                notchWidth = fallbackNotchWidth
            }
        } else {
            // 外接屏没有物理刘海遮挡，但仍沿用内建屏同款刘海宽高与折叠宽度，
            // 避免鼠标在双屏间移动时灵动岛「一个长、一个短」割裂感太强。
            hasNotch = false
            let ref = referenceNotchDimensions()
            notchWidth = ref.width
            notchHeight = ref.height
        }

        let collapsedWidth = notchWidth + collapsedEarWidth

        return NotchMetrics(
            screenFrame: screenFrame,
            hasNotch: hasNotch,
            notchWidth: notchWidth,
            notchHeight: notchHeight,
            collapsedSize: CGSize(width: collapsedWidth, height: notchHeight),
            expandedSize: expandedSize
        )
    }

    // MARK: Panel frame

    /// 永远水平居中、垂直贴顶：`x = midX - w/2`，`y = maxY - h`。
    ///
    /// - collapsed：严格等于 `collapsedSize`，**绝不留任何额外透明热区**，否则会挡住
    ///   屏幕顶部菜单栏的点击；唯一的例外是主动告警胶囊（`alertBannerVisible`），
    ///   只在冒泡的 6 秒里向下多留 32pt 并略扩宽度，胶囊一收立即缩回；
    /// - expanded：岛体四周再外扩 `shadowMargin`（左 / 右 / 下），让阴影自然衰减到 0%，
    ///   永远不被窗口边界硬裁出矩形灰边。顶部依旧贴在 `screenFrame.maxY`。
    ///
    /// 展开态高度可随内容自适应（`expandedHeight`），取值被钳制在
    /// `minExpandedHeight ... maxExpandedHeight`，宽度恒为 `expandedSize.width`：
    /// 顶边一动不动，只伸缩底边，阴影呼吸区永远完整。
    ///
    /// `alertBannerVisible`：收起态且正在冒泡主动告警时，向下多留 `alertBannerHeight`
    /// 给那行告警胶囊（宽度略扩到 `alertBannerMinWidth` 并保持水平居中）；展开态忽略。
    public static func panelFrame(
        for metrics: NotchMetrics,
        expanded: Bool,
        expandedHeight: CGFloat? = nil,
        alertBannerVisible: Bool = false
    ) -> CGRect {
        let width: CGFloat
        let height: CGFloat
        if expanded {
            let clampedHeight = min(
                max(expandedHeight ?? metrics.expandedSize.height, minExpandedHeight),
                maxExpandedHeight
            )
            width = metrics.expandedSize.width + shadowMargin * 2
            height = clampedHeight + shadowMargin
        } else {
            width = alertBannerVisible
                ? max(metrics.collapsedSize.width, alertBannerMinWidth)
                : metrics.collapsedSize.width
            height = metrics.collapsedSize.height + (alertBannerVisible ? alertBannerHeight : 0)
        }
        return CGRect(
            x: metrics.screenFrame.midX - width / 2,
            y: metrics.screenFrame.maxY - height,
            width: width,
            height: height
        )
    }

    // MARK: Hover hit rects

    /// 折叠态纯屏幕坐标热区：基于 `panelFrame(expanded: false)`，
    /// 顶边额外向上延伸 4pt，确保鼠标顶死屏幕顶部黑边时依然稳定命中，且不横向侵占菜单栏图标。
    public static func collapsedHitRect(
        for metrics: NotchMetrics,
        alertBannerVisible: Bool = false
    ) -> CGRect {
        let frame = panelFrame(
            for: metrics,
            expanded: false,
            alertBannerVisible: alertBannerVisible
        )
        return CGRect(
            x: frame.minX,
            y: frame.minY,
            width: frame.width,
            height: frame.height + 4
        )
    }

    /// 展开态纯屏幕坐标悬停容差区：基于当前实际内容高度（`clampedHeight`），
    /// 左 / 右 / 下各外扩 `cushion`（默认 12pt），顶部外扩 4pt。
    /// 紧凑态抽屉（如 220pt）移出可见底边下方即刻触发收起，不被固定 540pt 透明画布拖住。
    public static func expandedHoverRect(
        for metrics: NotchMetrics,
        expandedHeight: CGFloat,
        cushion: CGFloat = 12
    ) -> CGRect {
        let clampedHeight = min(
            max(expandedHeight, minExpandedHeight),
            maxExpandedHeight
        )
        let x = metrics.screenFrame.midX - metrics.expandedSize.width / 2
        let y = metrics.screenFrame.maxY - clampedHeight
        let width = metrics.expandedSize.width
        return CGRect(
            x: x - cushion,
            y: y - cushion,
            width: width + cushion * 2,
            height: clampedHeight + cushion + 4
        )
    }
}
