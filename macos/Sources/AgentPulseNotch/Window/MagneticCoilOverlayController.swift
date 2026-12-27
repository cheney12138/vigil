import AppKit
import Observation
import SwiftUI

// ============================================================================
// MagneticCoilOverlayController — 屏幕边缘窄带电磁感应覆盖层控制器
//
// 职责：
//   - 仅占据目标边缘 56pt 窄带（绝不全屏覆盖），置于浮窗正下方紧贴物理边缘；
//   - 全透明、无阴影、ignoresMouseEvents = true、不抢焦点；
//   - 180ms 闭合脉冲结束后（210ms，含 30ms 缓冲与 generation 防竞态）彻底 orderOut 归零。
// ============================================================================

@Observable
@MainActor
final class MagneticCoilRenderState {
    var edge: FloatingDockEdge = .none
    var intensity: CGFloat = 0
    var isLocked: Bool = false
    var railSpanLength: CGFloat = 200
    var railCenterOffset: CGFloat = 0
    var accentColor: Color = PulsePalette.sky
    var latchGeneration: UInt64 = 0
    var isDischarging: Bool = false
}

private struct MagneticCoilOverlayHostView: View {
    let state: MagneticCoilRenderState

    var body: some View {
        MagneticCoilFieldView(state: state)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

@MainActor
final class MagneticCoilOverlayController {
    static let bandThickness: CGFloat = 56
    static let spanPadding: CGFloat = 120
    private static let latchHideDelayNanoseconds: UInt64 = 210_000_000

    private static var isRunningUnderXCTest: Bool {
        let env = ProcessInfo.processInfo.environment
        return env["XCTestConfigurationFilePath"] != nil || NSClassFromString("XCTestCase") != nil
    }

    private let renderState = MagneticCoilRenderState()
    private var panel: NSPanel?
    private var hostingView: NSHostingView<MagneticCoilOverlayHostView>?
    private var dischargeHideTask: Task<Void, Never>?
    private var activeDischargeGeneration: UInt64 = 0

    init() {}

    /// 计算仅覆盖目标边缘窄带的窗口 frame，绝不全屏覆盖。
    static func overlayFrame(
        edge: FloatingDockEdge,
        railSpanCenter: CGFloat,
        railSpanLength: CGFloat,
        in visibleFrame: CGRect
    ) -> CGRect {
        guard edge != .none else { return .zero }

        let thickness = bandThickness
        if edge.isHorizontalEdge {
            let maxSpan = max(0, visibleFrame.width)
            let targetSpan = min(maxSpan, max(120, railSpanLength + spanPadding))
            let rawX = railSpanCenter - targetSpan * 0.5
            let minX = visibleFrame.minX
            let maxX = max(minX, visibleFrame.maxX - targetSpan)
            let clampedX = min(maxX, max(minX, rawX))
            let y = (edge == .top)
                ? visibleFrame.maxY - thickness
                : visibleFrame.minY
            return CGRect(x: clampedX, y: y, width: targetSpan, height: thickness)
        } else {
            let maxSpan = max(0, visibleFrame.height)
            let targetSpan = min(maxSpan, max(120, railSpanLength + spanPadding))
            let rawY = railSpanCenter - targetSpan * 0.5
            let minY = visibleFrame.minY
            let maxY = max(minY, visibleFrame.maxY - targetSpan)
            let clampedY = min(maxY, max(minY, rawY))
            let x = (edge == .right)
                ? visibleFrame.maxX - thickness
                : visibleFrame.minX
            return CGRect(x: x, y: clampedY, width: thickness, height: targetSpan)
        }
    }

    func updateField(
        evaluation: FloatingMagneticFieldEvaluation,
        visibleFrame: CGRect,
        accentColor: Color,
        windowLevel: NSWindow.Level
    ) {
        if evaluation.edge == .none || evaluation.inductionIntensity <= 0.001 {
            if !renderState.isDischarging && (panel?.isVisible == true || renderState.edge != .none) {
                hideImmediately()
            }
            return
        }

        dischargeHideTask?.cancel()
        dischargeHideTask = nil

        let overlay = ensurePanel()
        let frame = Self.overlayFrame(
            edge: evaluation.edge,
            railSpanCenter: evaluation.railSpanCenter,
            railSpanLength: evaluation.railSpanLength,
            in: visibleFrame
        )
        let resolvedLevel = Self.resolvedOverlayLevel(below: windowLevel)
        if overlay.level != resolvedLevel {
            overlay.level = resolvedLevel
        }
        if !framesApproximatelyEqual(overlay.frame, frame) {
            overlay.setFrame(frame, display: false)
        }

        let nextCenterOffset = Self.canvasCenterOffset(
            edge: evaluation.edge,
            railSpanCenter: evaluation.railSpanCenter,
            overlayFrame: frame
        )
        if renderState.edge != evaluation.edge {
            renderState.edge = evaluation.edge
        }
        if abs(renderState.intensity - evaluation.inductionIntensity) >= 0.02
            || (evaluation.inductionIntensity >= 0.99 && renderState.intensity < 0.99)
        {
            renderState.intensity = evaluation.inductionIntensity
        }
        if renderState.isLocked != evaluation.isLocked {
            renderState.isLocked = evaluation.isLocked
        }
        if abs(renderState.railSpanLength - evaluation.railSpanLength) >= 1.0 {
            renderState.railSpanLength = evaluation.railSpanLength
        }
        if abs(renderState.railCenterOffset - nextCenterOffset) >= 1.0 {
            renderState.railCenterOffset = nextCenterOffset
        }
        if renderState.isDischarging {
            renderState.isDischarging = false
        }
        if !overlay.isVisible {
            renderState.accentColor = accentColor
            overlay.orderFrontRegardless()
        }
    }

    func triggerLatchDischarge(
        edge: FloatingDockEdge,
        railSpanCenter: CGFloat,
        railSpanLength: CGFloat,
        visibleFrame: CGRect,
        accentColor: Color,
        windowLevel: NSWindow.Level
    ) {
        guard edge != .none else {
            hideImmediately()
            return
        }

        dischargeHideTask?.cancel()
        dischargeHideTask = nil
        activeDischargeGeneration &+= 1
        let generation = activeDischargeGeneration

        let overlay = ensurePanel()
        let frame = Self.overlayFrame(
            edge: edge,
            railSpanCenter: railSpanCenter,
            railSpanLength: railSpanLength,
            in: visibleFrame
        )
        overlay.level = Self.resolvedOverlayLevel(below: windowLevel)
        overlay.setFrame(frame, display: false)

        renderState.edge = edge
        renderState.intensity = 1.0
        renderState.isLocked = true
        renderState.railSpanLength = railSpanLength
        renderState.railCenterOffset = Self.canvasCenterOffset(
            edge: edge,
            railSpanCenter: railSpanCenter,
            overlayFrame: frame
        )
        renderState.accentColor = accentColor
        renderState.isDischarging = true
        renderState.latchGeneration &+= 1

        overlay.orderFrontRegardless()

        guard !Self.isRunningUnderXCTest else {
            return
        }

        dischargeHideTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: Self.latchHideDelayNanoseconds)
            } catch {
                return
            }
            guard let self, self.activeDischargeGeneration == generation else { return }
            self.hideImmediately()
        }
    }

    func hideImmediately() {
        dischargeHideTask?.cancel()
        dischargeHideTask = nil
        activeDischargeGeneration &+= 1

        renderState.edge = .none
        renderState.intensity = 0
        renderState.isLocked = false
        renderState.railCenterOffset = 0
        renderState.isDischarging = false

        if let existingPanel = panel {
            existingPanel.orderOut(nil)
            existingPanel.contentView = nil
        }
        hostingView = nil
        panel = nil
    }

    /// 将 AppKit 坐标下的 `railSpanCenter` 映射为 SwiftUI Canvas 相对中点的偏移量（处理角落钳制与 Y 轴翻转）。
    static func canvasCenterOffset(
        edge: FloatingDockEdge,
        railSpanCenter: CGFloat,
        overlayFrame: CGRect
    ) -> CGFloat {
        if edge.isHorizontalEdge {
            return railSpanCenter - overlayFrame.midX
        } else if edge.isSideEdge {
            // AppKit Y 向上增长，SwiftUI Canvas Y 向下增长
            return overlayFrame.midY - railSpanCenter
        }
        return 0
    }

    private static func resolvedOverlayLevel(below windowLevel: NSWindow.Level) -> NSWindow.Level {
        NSWindow.Level(rawValue: max(NSWindow.Level.normal.rawValue, windowLevel.rawValue - 1))
    }

    private func ensurePanel() -> NSPanel {
        if let panel {
            return panel
        }

        let newPanel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 240, height: Self.bandThickness),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        newPanel.isOpaque = false
        newPanel.backgroundColor = .clear
        newPanel.hasShadow = false
        newPanel.ignoresMouseEvents = true
        newPanel.hidesOnDeactivate = false
        newPanel.isReleasedWhenClosed = false
        newPanel.collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .ignoresCycle,
            .stationary,
        ]

        let host = NSHostingView(rootView: MagneticCoilOverlayHostView(state: renderState))
        host.wantsLayer = true
        host.layer?.backgroundColor = NSColor.clear.cgColor
        newPanel.contentView = host

        self.hostingView = host
        self.panel = newPanel
        return newPanel
    }

    private func framesApproximatelyEqual(_ lhs: CGRect, _ rhs: CGRect) -> Bool {
        abs(lhs.minX - rhs.minX) < 0.5 &&
            abs(lhs.minY - rhs.minY) < 0.5 &&
            abs(lhs.width - rhs.width) < 0.5 &&
            abs(lhs.height - rhs.height) < 0.5
    }
}
