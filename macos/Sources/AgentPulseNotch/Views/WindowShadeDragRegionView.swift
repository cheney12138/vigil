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
    var triggerGesture: FloatingBarExpandGesture? = nil
    var dragThreshold: CGFloat = 2.5
    var onTrigger: () -> Void
    var onDragStarted: (() -> Void)? = nil
    var onDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)? = nil
    var onDragEnded: (() -> Void)? = nil

    static func shouldTriggerShade(
        clickCount: Int,
        didDrag: Bool,
        gesture: FloatingBarExpandGesture,
        isBarSurface: Bool,
        suppressedByGesture: Bool = false
    ) -> Bool {
        _ = isBarSurface
        guard !didDrag, !suppressedByGesture else { return false }
        switch gesture {
        case .singleClick:
            return clickCount == 1
        case .doubleClick:
            return clickCount == 2
        case .hover:
            return false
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
        view.triggerGesture = triggerGesture
        view.dragThreshold = dragThreshold
        view.onTrigger = onTrigger
        view.onDragStarted = onDragStarted
        view.onDragMoved = onDragMoved
        view.onDragEnded = onDragEnded
        return view
    }

    func updateNSView(_ nsView: WindowShadeDragRegionNSView, context: Context) {
        nsView.triggerOnSingleClick = triggerOnSingleClick
        nsView.triggerGesture = triggerGesture
        nsView.dragThreshold = dragThreshold
        nsView.onTrigger = onTrigger
        nsView.onDragStarted = onDragStarted
        nsView.onDragMoved = onDragMoved
        nsView.onDragEnded = onDragEnded
    }
}

final class WindowShadeDragRegionNSView: NSView {
    var triggerOnSingleClick: Bool = false
    var triggerGesture: FloatingBarExpandGesture? = nil
    var dragThreshold: CGFloat = 2.5
    var onTrigger: (() -> Void)?
    var onDragStarted: (() -> Void)?
    var onDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)?
    var onDragEnded: (() -> Void)?

    private var dragStartMouseLocation: NSPoint = .zero
    private var dragStartWindowOrigin: NSPoint = .zero
    private var cachedVisibleFrames: [CGRect] = []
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
        cachedVisibleFrames = NSScreen.screens.map(FloatingWindowGeometry.dockableBounds(for:))
        didPerformDrag = false

        var releaseClickCount = event.clickCount
        var suppressedByGesture = TrackpadGestureSuppressionGuard.shared.isClickWakeSuppressed()
        let trackingMask: NSEvent.EventTypeMask = [
            .leftMouseDragged,
            .leftMouseUp,
            .beginGesture,
            .endGesture,
            .magnify,
            .smartMagnify,
            .swipe,
            .rotate,
        ]
        window.trackEvents(
            matching: trackingMask,
            timeout: NSEvent.foreverDuration,
            mode: .eventTracking
        ) { [weak self] nextEvent, stop in
            guard let self, let currentWindow = self.window, let nextEvent else {
                stop.pointee = true
                return
            }
            switch nextEvent.type {
            case .leftMouseDragged:
                guard !suppressedByGesture else { break }
                self.handleDragSample(in: currentWindow)
            case .leftMouseUp:
                releaseClickCount = nextEvent.clickCount
                stop.pointee = true
            case .beginGesture, .endGesture, .magnify, .smartMagnify, .swipe, .rotate:
                suppressedByGesture = true
                TrackpadGestureSuppressionGuard.shared.recordGestureEvent(type: nextEvent.type)
                if !self.didPerformDrag {
                    stop.pointee = true
                }
            default:
                break
            }
        }

        let dragged = didPerformDrag
        didPerformDrag = false
        cachedVisibleFrames = []

        if dragged {
            onDragEnded?()
            return
        }

        if !suppressedByGesture {
            suppressedByGesture = TrackpadGestureSuppressionGuard.shared.isClickWakeSuppressed()
        }

        let gesture: FloatingBarExpandGesture = triggerGesture ?? (triggerOnSingleClick ? .singleClick : .doubleClick)
        let shouldTrigger = WindowShadeDragRegionView.shouldTriggerShade(
            clickCount: releaseClickCount,
            didDrag: false,
            gesture: gesture,
            isBarSurface: gesture == .singleClick,
            suppressedByGesture: suppressedByGesture
        )
        if shouldTrigger {
            onTrigger?()
        }
    }

    private func handleDragSample(in window: NSWindow) {
        let currentMouse = NSEvent.mouseLocation
        let dx = currentMouse.x - dragStartMouseLocation.x
        let dy = currentMouse.y - dragStartMouseLocation.y

        if !didPerformDrag {
            guard hypot(dx, dy) > dragThreshold else { return }
            didPerformDrag = true
            let frameBeforeDragStart = window.frame
            onDragStarted?()
            // 若控制器在拖拽起步瞬间把 12×88pt 侧壁磁条恢复为 352×34pt 长条，重同步起点避免位置跳变。
            if window.frame != frameBeforeDragStart {
                dragStartWindowOrigin = window.frame.origin
                dragStartMouseLocation = currentMouse
            }
        }

        let effectiveDx = currentMouse.x - dragStartMouseLocation.x
        let effectiveDy = currentMouse.y - dragStartMouseLocation.y
        let proposed = NSPoint(
            x: dragStartWindowOrigin.x + effectiveDx,
            y: dragStartWindowOrigin.y + effectiveDy
        )
        let visibleFrames = cachedVisibleFrames.isEmpty
            ? NSScreen.screens.map(FloatingWindowGeometry.dockableBounds(for:))
            : cachedVisibleFrames
        let clamped = WindowShadeDragRegionView.clampedDragOrigin(
            proposedOrigin: proposed,
            windowSize: window.frame.size,
            cursorLocation: currentMouse,
            visibleFrames: visibleFrames
        )
        let finalOrigin = onDragMoved?(clamped, currentMouse, window.frame.size) ?? clamped
        let currentOrigin = window.frame.origin
        if abs(finalOrigin.x - currentOrigin.x) >= 0.25 || abs(finalOrigin.y - currentOrigin.y) >= 0.25 {
            window.setFrameOrigin(finalOrigin)
        }
    }
}
