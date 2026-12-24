import AppKit
import SwiftUI

// ============================================================================
// WindowShadeDragRegionView — AppKit 拖拽与双击/单击防冲突桥接
//
// 仅负责空白顶栏/静默长条上的鼠标手势：
//   - 按住位移 > dragThreshold (默认 4pt) → 基于全局坐标 1:1 手动拖窗，规避 performDrag 锚点漂移与吸附回弹
//   - 未拖拽时按 clickCount 触发 onTrigger（双击折叠/展开，或长条配置单击展开）
//   - 不依赖 mouseDownCanMoveWindow，避免单击/双击与原生拖拽相互吞噬
// ============================================================================

struct WindowShadeDragRegionView: NSViewRepresentable {
    var triggerOnSingleClick: Bool = false
    var dragThreshold: CGFloat = 4
    var onTrigger: () -> Void
    var onDragStarted: (() -> Void)? = nil
    var onDragEnded: (() -> Void)? = nil

    static func shouldTriggerShade(
        clickCount: Int,
        didDrag: Bool,
        gesture: FloatingBarExpandGesture,
        isBarSurface: Bool
    ) -> Bool {
        guard !didDrag else { return false }
        if !isBarSurface {
            return clickCount == 2
        }
        switch gesture {
        case .singleClick:
            return clickCount == 1
        case .doubleClick:
            return clickCount == 2
        }
    }

    /// 拖拽期间的纯函数边界钳制：
    /// - 纵向严格限制在光标所在屏幕的 visibleFrame 内（不进菜单栏、不沉 Dock 下）；
    /// - 横向使用所有屏幕 visibleFrames 并集，支持双屏无缝拖动；
    /// - 拖拽过程零磁吸阻力，确保贴顶状态下向下拖动 1:1 跟手。
    static func clampedDragOrigin(
        proposedOrigin: NSPoint,
        windowSize: CGSize,
        cursorLocation: NSPoint,
        visibleFrames: [CGRect]
    ) -> NSPoint {
        guard !visibleFrames.isEmpty else { return proposedOrigin }

        let targetFrame: CGRect
        if let containing = visibleFrames.first(where: { $0.contains(cursorLocation) }) {
            targetFrame = containing
        } else {
            targetFrame = visibleFrames.min(by: { lhs, rhs in
                squaredDistance(from: cursorLocation, to: lhs) < squaredDistance(from: cursorLocation, to: rhs)
            }) ?? visibleFrames[0]
        }

        let minY = targetFrame.minY
        let maxY = max(minY, targetFrame.maxY - windowSize.height)
        let clampedY = min(max(proposedOrigin.y, minY), maxY)

        let unionMinX = visibleFrames.map(\.minX).min() ?? targetFrame.minX
        let unionMaxX = visibleFrames.map(\.maxX).max() ?? targetFrame.maxX
        let maxX = max(unionMinX, unionMaxX - windowSize.width)
        let clampedX = min(max(proposedOrigin.x, unionMinX), maxX)

        return NSPoint(x: clampedX, y: clampedY)
    }

    private static func squaredDistance(from point: NSPoint, to rect: CGRect) -> CGFloat {
        let clampedX = min(max(point.x, rect.minX), rect.maxX)
        let clampedY = min(max(point.y, rect.minY), rect.maxY)
        let dx = point.x - clampedX
        let dy = point.y - clampedY
        return dx * dx + dy * dy
    }

    func makeNSView(context: Context) -> WindowShadeDragRegionNSView {
        let view = WindowShadeDragRegionNSView()
        view.triggerOnSingleClick = triggerOnSingleClick
        view.dragThreshold = dragThreshold
        view.onTrigger = onTrigger
        view.onDragStarted = onDragStarted
        view.onDragEnded = onDragEnded
        return view
    }

    func updateNSView(_ nsView: WindowShadeDragRegionNSView, context: Context) {
        nsView.triggerOnSingleClick = triggerOnSingleClick
        nsView.dragThreshold = dragThreshold
        nsView.onTrigger = onTrigger
        nsView.onDragStarted = onDragStarted
        nsView.onDragEnded = onDragEnded
    }
}

final class WindowShadeDragRegionNSView: NSView {
    var triggerOnSingleClick: Bool = false
    var dragThreshold: CGFloat = 4
    var onTrigger: (() -> Void)?
    var onDragStarted: (() -> Void)?
    var onDragEnded: (() -> Void)?

    private var dragStartMouseLocation: NSPoint = .zero
    private var dragStartWindowOrigin: NSPoint = .zero
    private var didPerformDrag = false

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override var mouseDownCanMoveWindow: Bool {
        false
    }

    override func mouseDown(with event: NSEvent) {
        guard let window else { return }
        dragStartMouseLocation = NSEvent.mouseLocation
        dragStartWindowOrigin = window.frame.origin
        didPerformDrag = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let window else { return }
        let currentMouse = NSEvent.mouseLocation
        let dx = currentMouse.x - dragStartMouseLocation.x
        let dy = currentMouse.y - dragStartMouseLocation.y

        if !didPerformDrag {
            guard hypot(dx, dy) > dragThreshold else { return }
            didPerformDrag = true
            onDragStarted?()
        }

        let proposed = NSPoint(
            x: dragStartWindowOrigin.x + dx,
            y: dragStartWindowOrigin.y + dy
        )
        let clamped = WindowShadeDragRegionView.clampedDragOrigin(
            proposedOrigin: proposed,
            windowSize: window.frame.size,
            cursorLocation: currentMouse,
            visibleFrames: NSScreen.screens.map(\.visibleFrame)
        )
        window.setFrameOrigin(clamped)
    }

    override func mouseUp(with event: NSEvent) {
        let dragged = didPerformDrag
        didPerformDrag = false

        if dragged {
            onDragEnded?()
            return
        }

        let gesture: FloatingBarExpandGesture = triggerOnSingleClick ? .singleClick : .doubleClick
        let shouldTrigger = WindowShadeDragRegionView.shouldTriggerShade(
            clickCount: event.clickCount,
            didDrag: false,
            gesture: gesture,
            isBarSurface: triggerOnSingleClick
        )
        if shouldTrigger {
            onTrigger?()
        }
    }
}
