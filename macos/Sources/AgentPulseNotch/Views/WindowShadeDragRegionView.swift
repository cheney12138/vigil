import AppKit
import QuartzCore
import SwiftUI

// ============================================================================
// WindowShadeDragRegionView — AppKit 拖拽与双击/单击防冲突桥接
//
// 仅负责空白顶栏/静默长条上的鼠标手势：
//   - 按住位移 > dragThreshold (默认 4pt) → 基于全局坐标 1:1 手动拖窗，规避 performDrag 锚点漂移与吸附回弹
//   - 未拖拽时按 clickCount 触发 onTrigger（双击折叠/展开，或长条配置单击展开）
//   - 不依赖 mouseDownCanMoveWindow，避免单击/双击与原生拖拽相互吞噬
// ============================================================================

private struct VigilFloatingDragLogicalRectProviderKey: EnvironmentKey {
    static let defaultValue: (() -> CGRect?)? = nil
}

extension EnvironmentValues {
    var vigilFloatingDragLogicalRectProvider: (() -> CGRect?)? {
        get { self[VigilFloatingDragLogicalRectProviderKey.self] }
        set { self[VigilFloatingDragLogicalRectProviderKey.self] = newValue }
    }
}

struct WindowShadeDragRegionView: NSViewRepresentable {
    @Environment(\.vigilFloatingDragLogicalRectProvider) private var dragLogicalRectProvider

    var triggerOnSingleClick: Bool = false
    var triggerGesture: FloatingBarExpandGesture? = nil
    var dragThreshold: CGFloat = 2.5
    var onTrigger: () -> Void
    var onPressStarted: (() -> Void)? = nil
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

    /// 将 AppKit 窗口局部逻辑热区（如拖拽收起过渡画布内 184×34pt 目标长条）转换为屏幕逻辑原点。
    static func logicalOrigin(forWindowOrigin windowOrigin: NSPoint, logicalRectInWindow: CGRect) -> NSPoint {
        NSPoint(x: windowOrigin.x + logicalRectInWindow.minX, y: windowOrigin.y + logicalRectInWindow.minY)
    }

    /// 将钳制/磁吸后的屏幕逻辑原点还原为宿主 NSPanel 窗口原点。
    static func windowOrigin(forLogicalOrigin logicalOrigin: NSPoint, logicalRectInWindow: CGRect) -> NSPoint {
        NSPoint(x: logicalOrigin.x - logicalRectInWindow.minX, y: logicalOrigin.y - logicalRectInWindow.minY)
    }

    /// 将窗口 origin 对齐到目标屏幕 backing pixel 网格，消除 ProMotion 120Hz 拖拽亚像素重影。
    static func pixelAlignedOrigin(_ origin: NSPoint, backingScaleFactor: CGFloat) -> NSPoint {
        let scale = backingScaleFactor > 0 ? backingScaleFactor : 1
        return NSPoint(
            x: (origin.x * scale).rounded() / scale,
            y: (origin.y * scale).rounded() / scale
        )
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
        view.dragLogicalRectProvider = dragLogicalRectProvider
        view.onTrigger = onTrigger
        view.onPressStarted = onPressStarted
        view.onDragStarted = onDragStarted
        view.onDragMoved = onDragMoved
        view.onDragEnded = onDragEnded
        return view
    }

    func updateNSView(_ nsView: WindowShadeDragRegionNSView, context: Context) {
        nsView.triggerOnSingleClick = triggerOnSingleClick
        nsView.triggerGesture = triggerGesture
        nsView.dragThreshold = dragThreshold
        nsView.dragLogicalRectProvider = dragLogicalRectProvider
        nsView.onTrigger = onTrigger
        nsView.onPressStarted = onPressStarted
        nsView.onDragStarted = onDragStarted
        nsView.onDragMoved = onDragMoved
        nsView.onDragEnded = onDragEnded
    }
}

private final class DragDisplayLinkProxy: NSObject {
    weak var owner: WindowShadeDragRegionNSView?

    init(owner: WindowShadeDragRegionNSView) {
        self.owner = owner
    }

    @objc func onTick(_ link: CADisplayLink) {
        owner?.handleDisplayLinkTick(link)
    }
}

final class WindowShadeDragRegionNSView: NSView {
    var triggerOnSingleClick: Bool = false
    var triggerGesture: FloatingBarExpandGesture? = nil
    var dragThreshold: CGFloat = 2.5
    var dragLogicalRectProvider: (() -> CGRect?)?
    var onTrigger: (() -> Void)?
    var onPressStarted: (() -> Void)?
    var onDragStarted: (() -> Void)?
    var onDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)?
    var onDragEnded: (() -> Void)?

    private var dragStartMouseLocation: NSPoint = .zero
    private var dragStartLogicalOrigin: NSPoint = .zero
    private var cachedVisibleFrames: [CGRect] = []
    private var didPerformDrag = false
    private var dragDisplayLink: CADisplayLink?
    private var hasPendingDragSample = false
    private var lastCommittedMouseLocation: NSPoint = .zero
    private weak var activeDragWindow: NSWindow?

    deinit {
        dragDisplayLink?.invalidate()
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override var mouseDownCanMoveWindow: Bool {
        false
    }

    private func activeLogicalRect(in window: NSWindow) -> CGRect {
        if let provided = dragLogicalRectProvider?(), provided.width > 0, provided.height > 0 {
            return provided
        }
        return CGRect(origin: .zero, size: window.frame.size)
    }

    override func mouseDown(with event: NSEvent) {
        guard let trackedWindow = self.window else { return }
        onPressStarted?()
        dragStartMouseLocation = NSEvent.mouseLocation
        dragStartLogicalOrigin = WindowShadeDragRegionView.logicalOrigin(
            forWindowOrigin: trackedWindow.frame.origin,
            logicalRectInWindow: activeLogicalRect(in: trackedWindow)
        )
        cachedVisibleFrames = NSScreen.screens.map(FloatingWindowGeometry.dockableBounds(for:))
        didPerformDrag = false
        hasPendingDragSample = false
        lastCommittedMouseLocation = dragStartMouseLocation
        activeDragWindow = nil

        defer {
            stopDragDisplayLink()
            activeDragWindow = nil
            hasPendingDragSample = false
        }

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
        trackedWindow.trackEvents(
            matching: trackingMask,
            timeout: NSEvent.foreverDuration,
            mode: .eventTracking
        ) { [weak self] nextEvent, stop in
            guard let self, let nextEvent else {
                stop.pointee = true
                return
            }
            switch nextEvent.type {
            case .leftMouseDragged:
                guard !suppressedByGesture else { break }
                self.handleDragEvent(in: trackedWindow)
            case .leftMouseUp:
                self.stopDragDisplayLink()
                if self.didPerformDrag {
                    self.commitLatestDragOrigin(in: trackedWindow)
                }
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

        stopDragDisplayLink()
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

    private func handleDragEvent(in window: NSWindow) {
        if !didPerformDrag {
            let currentMouse = NSEvent.mouseLocation
            let dx = currentMouse.x - dragStartMouseLocation.x
            let dy = currentMouse.y - dragStartMouseLocation.y
            guard hypot(dx, dy) > dragThreshold else { return }
            didPerformDrag = true
            activeDragWindow = window
            let logicalRectBefore = activeLogicalRect(in: window)
            let logicalFrameBefore = CGRect(
                origin: WindowShadeDragRegionView.logicalOrigin(
                    forWindowOrigin: window.frame.origin,
                    logicalRectInWindow: logicalRectBefore
                ),
                size: logicalRectBefore.size
            )
            onDragStarted?()
            // 若控制器在拖拽起步瞬间调整了逻辑目标矩形（如侧壁磁条恢复为长条、或切入拖拽收起过渡画布），重同步起点避免位置跳变。
            let logicalRectAfter = activeLogicalRect(in: window)
            let logicalFrameAfter = CGRect(
                origin: WindowShadeDragRegionView.logicalOrigin(
                    forWindowOrigin: window.frame.origin,
                    logicalRectInWindow: logicalRectAfter
                ),
                size: logicalRectAfter.size
            )
            if logicalFrameAfter != logicalFrameBefore {
                dragStartLogicalOrigin = logicalFrameAfter.origin
                dragStartMouseLocation = currentMouse
            }
            startDragDisplayLink(for: window)
            commitLatestDragOrigin(in: window)
            return
        }
        hasPendingDragSample = true
    }

    private func startDragDisplayLink(for window: NSWindow) {
        stopDragDisplayLink()
        let proxy = DragDisplayLinkProxy(owner: self)
        let link = window.displayLink(target: proxy, selector: #selector(DragDisplayLinkProxy.onTick(_:)))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        dragDisplayLink = link
    }

    private func stopDragDisplayLink() {
        dragDisplayLink?.invalidate()
        dragDisplayLink = nil
    }

    fileprivate func handleDisplayLinkTick(_ link: CADisplayLink) {
        _ = link
        guard didPerformDrag, let currentWindow = activeDragWindow ?? self.window else { return }
        let currentMouse = NSEvent.mouseLocation
        if hasPendingDragSample
            || abs(currentMouse.x - lastCommittedMouseLocation.x) >= 0.1
            || abs(currentMouse.y - lastCommittedMouseLocation.y) >= 0.1
        {
            hasPendingDragSample = false
            commitLatestDragOrigin(in: currentWindow)
        }
    }

    private func commitLatestDragOrigin(in window: NSWindow) {
        let currentMouse = NSEvent.mouseLocation
        let effectiveDx = currentMouse.x - dragStartMouseLocation.x
        let effectiveDy = currentMouse.y - dragStartMouseLocation.y
        let localRect = activeLogicalRect(in: window)
        let proposedLogical = NSPoint(
            x: dragStartLogicalOrigin.x + effectiveDx,
            y: dragStartLogicalOrigin.y + effectiveDy
        )
        let visibleFrames = cachedVisibleFrames.isEmpty
            ? NSScreen.screens.map(FloatingWindowGeometry.dockableBounds(for:))
            : cachedVisibleFrames
        let clampedLogical = WindowShadeDragRegionView.clampedDragOrigin(
            proposedOrigin: proposedLogical,
            windowSize: localRect.size,
            cursorLocation: currentMouse,
            visibleFrames: visibleFrames
        )
        let finalLogical = onDragMoved?(clampedLogical, currentMouse, localRect.size) ?? clampedLogical
        let finalWindowOrigin = WindowShadeDragRegionView.windowOrigin(
            forLogicalOrigin: finalLogical,
            logicalRectInWindow: localRect
        )
        let scale = window.backingScaleFactor > 0 ? window.backingScaleFactor : 1
        let aligned = WindowShadeDragRegionView.pixelAlignedOrigin(finalWindowOrigin, backingScaleFactor: scale)
        lastCommittedMouseLocation = currentMouse
        let currentOrigin = window.frame.origin
        let threshold = 0.25 / max(1, scale)
        if abs(aligned.x - currentOrigin.x) >= threshold || abs(aligned.y - currentOrigin.y) >= threshold {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            window.setFrameOrigin(aligned)
            CATransaction.commit()
        }
    }
}
