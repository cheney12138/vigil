import AppKit
import Foundation

// ============================================================================
// FloatingWindowGeometry — pure geometry & per-display persistence for
// floating window / WindowShade bar mode (AppKit bottom-left coordinates).
// ============================================================================

public enum FloatingDockEdge: String, Codable, CaseIterable, Equatable, Sendable {
    case none
    case top
    case bottom
    case left
    case right

    public var isDocked: Bool { self != .none }
    public var isHorizontalEdge: Bool { self == .top || self == .bottom }
    public var isSideEdge: Bool { self == .left || self == .right }
}

public struct FloatingWindowDisplayFrameRecord: Codable, Equatable, Sendable {
    public var x: Double
    public var topY: Double
    public var isShaded: Bool
    public var dockEdge: FloatingDockEdge

    private enum CodingKeys: String, CodingKey {
        case x
        case topY
        case isShaded
        case dockEdge
    }

    public init(x: Double, topY: Double, isShaded: Bool, dockEdge: FloatingDockEdge = .none) {
        self.x = x
        self.topY = topY
        self.isShaded = isShaded
        self.dockEdge = dockEdge
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.x = try container.decode(Double.self, forKey: .x)
        self.topY = try container.decode(Double.self, forKey: .topY)
        self.isShaded = try container.decode(Bool.self, forKey: .isShaded)
        self.dockEdge = try container.decodeIfPresent(FloatingDockEdge.self, forKey: .dockEdge) ?? .none
    }
}

public struct FloatingMagneticFieldEvaluation: Equatable, Sendable {
    public let edge: FloatingDockEdge
    public let rawDistance: CGFloat
    public let inductionIntensity: CGFloat
    public let isLocked: Bool
    public let pulledOrigin: CGPoint
    public let snappedOrigin: CGPoint
    public let railSpanCenter: CGFloat
    public let railSpanLength: CGFloat

    public static let none = FloatingMagneticFieldEvaluation(
        edge: .none,
        rawDistance: .infinity,
        inductionIntensity: 0,
        isLocked: false,
        pulledOrigin: .zero,
        snappedOrigin: .zero,
        railSpanCenter: 0,
        railSpanLength: 0
    )
}

public struct FloatingWindowTransitionResult: Equatable, Sendable {
    public let frame: CGRect
    public let pushedUpFromTopY: CGFloat?

    public init(frame: CGRect, pushedUpFromTopY: CGFloat? = nil) {
        self.frame = frame
        self.pushedUpFromTopY = pushedUpFromTopY
    }
}

public enum FloatingWindowGeometry {
    public static let expandedWidth: CGFloat = 580
    public static let minExpandedHeight: CGFloat = 110
    public static let maxExpandedHeight: CGFloat = 540
    public static let silentBarWidth: CGFloat = 184
    public static let silentBarHeight: CGFloat = 34
    public static let cornerRadiusExpanded: CGFloat = 16
    public static let cornerRadiusBar: CGFloat = 17
    public static let safeEdgeMargin: CGFloat = 8
    public static let magneticSnapThreshold: CGFloat = 16
    public static let dockedTopMargin: CGFloat = 0
    public static let dockedHorizontalMargin: CGFloat = 2
    public static let dockedSideMargin: CGFloat = 0
    public static let inductionProximityThreshold: CGFloat = 44
    public static let magneticCaptureThreshold: CGFloat = 16
    public static let magneticEscapeThreshold: CGFloat = 18
    public static let magneticPullStrength: CGFloat = 0.22
    public static let sideEdgeStripWidth: CGFloat = 12
    public static let sideEdgeStripHeight: CGFloat = 88
    public static let dockedCornerFlatRadius: CGFloat = 6
    public static let sideStripOuterCornerRadius: CGFloat = 8
    private static let seamAdjacencyTolerance: CGFloat = 24
    private static let dockPriorityOrder: [FloatingDockEdge] = [.top, .right, .left, .bottom]

    @MainActor
    public static func displayFingerprint(for screen: NSScreen) -> String {
        let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        let displayID = number.map { CGDirectDisplayID($0.uint32Value) }
        return displayFingerprint(
            displayID: displayID,
            localizedName: screen.localizedName,
            frameSize: screen.frame.size
        )
    }

    public static func displayFingerprint(
        displayID: UInt32?,
        localizedName: String,
        frameSize: CGSize
    ) -> String {
        let width = max(0, Int(frameSize.width.rounded()))
        let height = max(0, Int(frameSize.height.rounded()))
        if let displayID, displayID != 0 {
            return "id:\(displayID)|\(width)x\(height)"
        }
        let normalizedName = localizedName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "|", with: "_")
        let safeName = normalizedName.isEmpty ? "unknown" : normalizedName
        return "name:\(safeName)|\(width)x\(height)"
    }

    /// 浮窗可拖动与四边吸附的完整边界：左/右/底遵循 `visibleFrame`（避让 Dock），
    /// 顶边上探至屏幕物理顶缘 `screenFrame.maxY`（越过菜单栏直达屏幕物理顶部）。
    public static func dockableBounds(
        screenFrame: CGRect,
        visibleFrame: CGRect
    ) -> CGRect {
        CGRect(
            x: visibleFrame.minX,
            y: visibleFrame.minY,
            width: visibleFrame.width,
            height: max(visibleFrame.height, screenFrame.maxY - visibleFrame.minY)
        )
    }

    @MainActor
    public static func dockableBounds(for screen: NSScreen) -> CGRect {
        dockableBounds(screenFrame: screen.frame, visibleFrame: screen.visibleFrame)
    }

    public static func clampedExpandedHeight(_ height: CGFloat) -> CGFloat {
        guard height.isFinite else { return minExpandedHeight }
        return min(maxExpandedHeight, max(minExpandedHeight, height))
    }

    public static func defaultFrame(size: CGSize, in visibleFrame: CGRect) -> CGRect {
        let x = visibleFrame.midX - size.width / 2
        let topY = visibleFrame.maxY - 24
        let raw = CGRect(x: x, y: topY - size.height, width: size.width, height: size.height)
        return clampedFrame(raw, in: visibleFrame)
    }

    public static func clampedFrame(
        _ frame: CGRect,
        in visibleFrame: CGRect,
        margin: CGFloat = safeEdgeMargin
    ) -> CGRect {
        let safeMargin = max(0, margin)
        let width = max(0, frame.width)
        let height = max(0, frame.height)

        let minX = visibleFrame.minX + safeMargin
        let maxX = visibleFrame.maxX - safeMargin - width
        let minY = visibleFrame.minY + safeMargin
        let maxY = visibleFrame.maxY - safeMargin - height

        let x: CGFloat
        if minX <= maxX {
            x = min(maxX, max(minX, frame.origin.x))
        } else {
            x = visibleFrame.midX - width / 2
        }

        let y: CGFloat
        if minY <= maxY {
            y = min(maxY, max(minY, frame.origin.y))
        } else {
            y = visibleFrame.maxY - height
        }

        return CGRect(x: x, y: y, width: width, height: height)
    }

    public static func snappedFrame(
        _ frame: CGRect,
        in visibleFrame: CGRect,
        threshold: CGFloat = magneticSnapThreshold,
        margin: CGFloat = safeEdgeMargin
    ) -> CGRect {
        let safeMargin = max(0, margin)
        let safeThreshold = max(0, threshold)
        var candidate = frame

        let targetMinX = visibleFrame.minX + safeMargin
        let targetMaxX = visibleFrame.maxX - safeMargin - candidate.width
        let targetMinY = visibleFrame.minY + safeMargin
        let targetMaxY = visibleFrame.maxY - safeMargin - candidate.height

        if targetMinX <= targetMaxX {
            let distLeft = abs(candidate.minX - targetMinX)
            let distRight = abs(candidate.minX - targetMaxX)
            if distLeft <= safeThreshold && distLeft <= distRight {
                candidate.origin.x = targetMinX
            } else if distRight <= safeThreshold {
                candidate.origin.x = targetMaxX
            }
        }

        if targetMinY <= targetMaxY {
            let distBottom = abs(candidate.minY - targetMinY)
            let distTop = abs(candidate.minY - targetMaxY)
            if distBottom <= safeThreshold && distBottom <= distTop {
                candidate.origin.y = targetMinY
            } else if distTop <= safeThreshold {
                candidate.origin.y = targetMaxY
            }
        }

        return clampedFrame(candidate, in: visibleFrame, margin: safeMargin)
    }

    public static func evaluateMagneticField(
        proposedOrigin: CGPoint,
        windowSize: CGSize,
        in visibleFrame: CGRect,
        allVisibleFrames: [CGRect] = [],
        previousLockedEdge: FloatingDockEdge = .none,
        enabled: Bool = true
    ) -> FloatingMagneticFieldEvaluation {
        guard enabled else {
            return FloatingMagneticFieldEvaluation(
                edge: .none,
                rawDistance: .infinity,
                inductionIntensity: 0,
                isLocked: false,
                pulledOrigin: proposedOrigin,
                snappedOrigin: proposedOrigin,
                railSpanCenter: 0,
                railSpanLength: 0
            )
        }

        let targetTopY = visibleFrame.maxY - dockedTopMargin - windowSize.height
        let targetBottomY = visibleFrame.minY + dockedHorizontalMargin
        let targetLeftX = visibleFrame.minX + dockedSideMargin
        let targetRightX = visibleFrame.maxX - dockedSideMargin - windowSize.width

        var distances: [(edge: FloatingDockEdge, distance: CGFloat, targetAxis: CGFloat)] = []
        for edge in dockPriorityOrder {
            let isSeam = isSharedSeamEdge(edge, of: visibleFrame, in: allVisibleFrames)
            let signed: CGFloat
            let targetAxis: CGFloat
            switch edge {
            case .top:
                targetAxis = targetTopY
                signed = targetTopY - proposedOrigin.y
            case .right:
                targetAxis = targetRightX
                signed = targetRightX - proposedOrigin.x
            case .left:
                targetAxis = targetLeftX
                signed = proposedOrigin.x - targetLeftX
            case .bottom:
                targetAxis = targetBottomY
                signed = proposedOrigin.y - targetBottomY
            case .none:
                continue
            }
            let distance = isSeam ? abs(signed) : max(0, signed)
            distances.append((edge, distance, targetAxis))
        }

        guard let minDistance = distances.map(\.distance).min(),
              minDistance <= inductionProximityThreshold,
              let best = distances.first(where: { $0.distance <= minDistance + 0.5 })
        else {
            return FloatingMagneticFieldEvaluation(
                edge: .none,
                rawDistance: .infinity,
                inductionIntensity: 0,
                isLocked: false,
                pulledOrigin: proposedOrigin,
                snappedOrigin: proposedOrigin,
                railSpanCenter: 0,
                railSpanLength: 0
            )
        }

        let normalized = max(0, min(1, 1 - best.distance / inductionProximityThreshold))
        let inductionIntensity = normalized * normalized
        let isLocked: Bool
        if previousLockedEdge == best.edge {
            isLocked = best.distance <= magneticEscapeThreshold
        } else {
            isLocked = best.distance <= magneticCaptureThreshold
        }

        let snappedOrigin: CGPoint
        let pulledOrigin: CGPoint
        switch best.edge {
        case .top, .bottom:
            let clampedX = clampedAxis(
                proposedOrigin.x,
                minValue: visibleFrame.minX + safeEdgeMargin,
                maxValue: visibleFrame.maxX - safeEdgeMargin - windowSize.width,
                fallback: visibleFrame.midX - windowSize.width / 2
            )
            snappedOrigin = CGPoint(x: clampedX, y: best.targetAxis)
            if isLocked {
                let delta = proposedOrigin.y - best.targetAxis
                let u = min(1, abs(delta) / magneticEscapeThreshold)
                let pullWeight = (1 - u) * (1 - u)
                let pulledY = best.targetAxis + delta * (1.0 - magneticPullStrength * pullWeight)
                pulledOrigin = CGPoint(x: proposedOrigin.x, y: pulledY)
            } else {
                pulledOrigin = proposedOrigin
            }
        case .left, .right:
            let clampedY = clampedAxis(
                proposedOrigin.y,
                minValue: visibleFrame.minY + safeEdgeMargin,
                maxValue: visibleFrame.maxY - safeEdgeMargin - windowSize.height,
                fallback: visibleFrame.midY - windowSize.height / 2
            )
            snappedOrigin = CGPoint(x: best.targetAxis, y: clampedY)
            if isLocked {
                let delta = proposedOrigin.x - best.targetAxis
                let u = min(1, abs(delta) / magneticEscapeThreshold)
                let pullWeight = (1 - u) * (1 - u)
                let pulledX = best.targetAxis + delta * (1.0 - magneticPullStrength * pullWeight)
                pulledOrigin = CGPoint(x: pulledX, y: proposedOrigin.y)
            } else {
                pulledOrigin = proposedOrigin
            }
        case .none:
            snappedOrigin = proposedOrigin
            pulledOrigin = proposedOrigin
        }

        let railSpanLength: CGFloat
        let railSpanCenter: CGFloat
        if best.edge.isHorizontalEdge {
            let maxSpan = max(0, visibleFrame.width - 32)
            railSpanLength = min(maxSpan, max(120, windowSize.width * 0.72))
            railSpanCenter = clampedCenter(
                pulledOrigin.x + windowSize.width / 2,
                minValue: visibleFrame.minX + railSpanLength / 2 + 12,
                maxValue: visibleFrame.maxX - railSpanLength / 2 - 12
            )
        } else {
            let maxSpan = max(0, visibleFrame.height - 32)
            railSpanLength = min(maxSpan, max(96, max(windowSize.height, sideEdgeStripHeight) * 0.85))
            railSpanCenter = clampedCenter(
                pulledOrigin.y + windowSize.height / 2,
                minValue: visibleFrame.minY + railSpanLength / 2 + 12,
                maxValue: visibleFrame.maxY - railSpanLength / 2 - 12
            )
        }

        return FloatingMagneticFieldEvaluation(
            edge: best.edge,
            rawDistance: best.distance,
            inductionIntensity: inductionIntensity,
            isLocked: isLocked,
            pulledOrigin: pulledOrigin,
            snappedOrigin: snappedOrigin,
            railSpanCenter: railSpanCenter,
            railSpanLength: railSpanLength
        )
    }

    public static func inferredDockEdge(
        for frame: CGRect,
        in visibleFrame: CGRect,
        tolerance: CGFloat = 10
    ) -> FloatingDockEdge {
        let safeTolerance = max(0, tolerance)
        let checks: [(FloatingDockEdge, CGFloat)] = [
            (.top, abs(frame.maxY - (visibleFrame.maxY - dockedTopMargin))),
            (.right, abs(frame.maxX - (visibleFrame.maxX - dockedSideMargin))),
            (.left, abs(frame.minX - (visibleFrame.minX + dockedSideMargin))),
            (.bottom, abs(frame.minY - (visibleFrame.minY + dockedHorizontalMargin))),
        ]
        for (edge, distance) in checks where distance <= safeTolerance {
            return edge
        }
        return .none
    }

    public static func dockedFrame(
        for frame: CGRect,
        edge: FloatingDockEdge,
        in visibleFrame: CGRect
    ) -> CGRect {
        let width = max(0, frame.width)
        let height = max(0, frame.height)
        switch edge {
        case .none:
            return clampedFrame(frame, in: visibleFrame)
        case .top:
            let x = clampedAxis(
                frame.origin.x,
                minValue: visibleFrame.minX + safeEdgeMargin,
                maxValue: visibleFrame.maxX - safeEdgeMargin - width,
                fallback: visibleFrame.midX - width / 2
            )
            return CGRect(x: x, y: visibleFrame.maxY - dockedTopMargin - height, width: width, height: height)
        case .bottom:
            let x = clampedAxis(
                frame.origin.x,
                minValue: visibleFrame.minX + safeEdgeMargin,
                maxValue: visibleFrame.maxX - safeEdgeMargin - width,
                fallback: visibleFrame.midX - width / 2
            )
            return CGRect(x: x, y: visibleFrame.minY + dockedHorizontalMargin, width: width, height: height)
        case .left:
            let y = clampedAxis(
                frame.origin.y,
                minValue: visibleFrame.minY + safeEdgeMargin,
                maxValue: visibleFrame.maxY - safeEdgeMargin - height,
                fallback: visibleFrame.midY - height / 2
            )
            return CGRect(x: visibleFrame.minX + dockedSideMargin, y: y, width: width, height: height)
        case .right:
            let y = clampedAxis(
                frame.origin.y,
                minValue: visibleFrame.minY + safeEdgeMargin,
                maxValue: visibleFrame.maxY - safeEdgeMargin - height,
                fallback: visibleFrame.midY - height / 2
            )
            return CGRect(x: visibleFrame.maxX - dockedSideMargin - width, y: y, width: width, height: height)
        }
    }

    public static func sideEdgeStripFrame(
        anchorMidY: CGFloat,
        edge: FloatingDockEdge,
        in visibleFrame: CGRect
    ) -> CGRect {
        let x = (edge == .right)
            ? visibleFrame.maxX - sideEdgeStripWidth
            : visibleFrame.minX
        let y = clampedAxis(
            anchorMidY - sideEdgeStripHeight / 2,
            minValue: visibleFrame.minY + safeEdgeMargin,
            maxValue: visibleFrame.maxY - safeEdgeMargin - sideEdgeStripHeight,
            fallback: visibleFrame.midY - sideEdgeStripHeight / 2
        )
        return CGRect(x: x, y: y, width: sideEdgeStripWidth, height: sideEdgeStripHeight)
    }

    public static func sideEdgeSlideOutBarFrame(
        fromStripFrame stripFrame: CGRect,
        edge: FloatingDockEdge,
        in visibleFrame: CGRect
    ) -> CGRect {
        let x = (edge == .right)
            ? visibleFrame.maxX - silentBarWidth
            : visibleFrame.minX
        let y = clampedAxis(
            stripFrame.midY - silentBarHeight / 2,
            minValue: visibleFrame.minY + safeEdgeMargin,
            maxValue: visibleFrame.maxY - safeEdgeMargin - silentBarHeight,
            fallback: visibleFrame.midY - silentBarHeight / 2
        )
        return CGRect(x: x, y: y, width: silentBarWidth, height: silentBarHeight)
    }

    /// 展开态或侧壁磁条起拖瞬间收起为静默长条时，以当前光标为中心定位 184×34pt 胶囊并钳制在目标屏可停靠区域内，
    /// 保证无论用户抓住 580pt 抽屉哪一侧或 88pt 侧壁磁条上下端，胶囊均精准贴合光标正下方不脱手。
    public static func dragCollapsedBarFrame(
        around cursorLocation: CGPoint,
        in dockableBounds: CGRect
    ) -> CGRect {
        let size = CGSize(width: silentBarWidth, height: silentBarHeight)
        let minX = dockableBounds.minX
        let maxX = max(minX, dockableBounds.maxX - size.width)
        let minY = dockableBounds.minY
        let maxY = max(minY, dockableBounds.maxY - size.height)
        let x = min(maxX, max(minX, cursorLocation.x - size.width * 0.5))
        let y = min(maxY, max(minY, cursorLocation.y - size.height * 0.5))
        return CGRect(x: x, y: y, width: size.width, height: size.height)
    }

    /// 侧壁半收磁条（12×88pt）直接无缝展开为 580pt 抽屉时的目标 frame：
    /// - 水平紧贴原停靠侧壁（dockedSideMargin = 0），壳体从屏幕边缘横向滑出；
    /// - 垂直以磁条中点（anchorMidY）为对称中心展开并钳制在 visibleFrame 内，
    ///   保证原 12×88pt 磁条区域与悬停光标 100% 落入展开后的抽屉内部，杜绝展开后光标落空误收起。
    public static func sideEdgeExpandedFrame(
        anchorMidY: CGFloat,
        targetSize: CGSize,
        edge: FloatingDockEdge,
        in visibleFrame: CGRect
    ) -> CGRect {
        let width = max(0, targetSize.width)
        let height = max(0, targetSize.height)
        let x = (edge == .right)
            ? (visibleFrame.maxX - dockedSideMargin - width)
            : (visibleFrame.minX + dockedSideMargin)
        let y = clampedAxis(
            anchorMidY - height / 2,
            minValue: visibleFrame.minY + safeEdgeMargin,
            maxValue: visibleFrame.maxY - safeEdgeMargin - height,
            fallback: visibleFrame.midY - height / 2
        )
        return CGRect(x: x, y: y, width: width, height: height)
    }

    public static func computeTransitionFrame(
        current: CGRect,
        targetSize: CGSize,
        visibleFrame: CGRect,
        isShadingToBar: Bool,
        savedPrePushTopY: CGFloat?,
        dockEdge: FloatingDockEdge = .none
    ) -> FloatingWindowTransitionResult {
        let safeMargin = safeEdgeMargin
        let targetWidth = max(0, targetSize.width)
        let targetHeight = max(0, targetSize.height)

        let clampedX: CGFloat
        switch dockEdge {
        case .left:
            clampedX = visibleFrame.minX + dockedSideMargin
        case .right:
            clampedX = visibleFrame.maxX - dockedSideMargin - targetWidth
        case .none, .top, .bottom:
            let rawX: CGFloat
            if abs(targetWidth - current.width) > 0.5 {
                if current.midX > visibleFrame.midX {
                    rawX = current.maxX - targetWidth
                } else {
                    rawX = current.minX
                }
            } else {
                rawX = current.minX
            }

            let minAllowedX = visibleFrame.minX + safeMargin
            let maxAllowedX = visibleFrame.maxX - safeMargin - targetWidth
            if minAllowedX <= maxAllowedX {
                clampedX = min(maxAllowedX, max(minAllowedX, rawX))
            } else {
                clampedX = visibleFrame.midX - targetWidth / 2
            }
        }

        let minAllowedY = visibleFrame.minY + (dockEdge == .bottom ? dockedHorizontalMargin : safeMargin)
        let maxAllowedY = visibleFrame.maxY - (dockEdge == .top ? dockedTopMargin : safeMargin) - targetHeight

        if isShadingToBar {
            let targetTopY: CGFloat
            if dockEdge == .top {
                targetTopY = visibleFrame.maxY - dockedTopMargin
            } else if dockEdge == .bottom {
                targetTopY = minAllowedY + targetHeight
            } else {
                targetTopY = savedPrePushTopY ?? current.maxY
            }
            let rawY = targetTopY - targetHeight
            let clampedY: CGFloat
            if minAllowedY <= maxAllowedY {
                clampedY = min(maxAllowedY, max(minAllowedY, rawY))
            } else {
                clampedY = visibleFrame.maxY - targetHeight
            }
            return FloatingWindowTransitionResult(
                frame: CGRect(x: clampedX, y: clampedY, width: targetWidth, height: targetHeight),
                pushedUpFromTopY: nil
            )
        } else {
            let desiredTopY: CGFloat
            if dockEdge == .top {
                desiredTopY = visibleFrame.maxY - dockedTopMargin
            } else if dockEdge == .bottom {
                desiredTopY = minAllowedY + silentBarHeight
            } else {
                desiredTopY = savedPrePushTopY ?? current.maxY
            }
            let desiredY = desiredTopY - targetHeight
            if minAllowedY <= maxAllowedY {
                if desiredY < minAllowedY {
                    let pushedY = min(minAllowedY, maxAllowedY)
                    return FloatingWindowTransitionResult(
                        frame: CGRect(x: clampedX, y: pushedY, width: targetWidth, height: targetHeight),
                        pushedUpFromTopY: savedPrePushTopY ?? desiredTopY
                    )
                } else {
                    let clampedY = min(maxAllowedY, desiredY)
                    return FloatingWindowTransitionResult(
                        frame: CGRect(x: clampedX, y: clampedY, width: targetWidth, height: targetHeight),
                        pushedUpFromTopY: nil
                    )
                }
            } else {
                return FloatingWindowTransitionResult(
                    frame: CGRect(
                        x: clampedX,
                        y: visibleFrame.maxY - targetHeight,
                        width: targetWidth,
                        height: targetHeight
                    ),
                    pushedUpFromTopY: savedPrePushTopY ?? desiredTopY
                )
            }
        }
    }

    private static func isSharedSeamEdge(
        _ edge: FloatingDockEdge,
        of visibleFrame: CGRect,
        in allVisibleFrames: [CGRect]
    ) -> Bool {
        guard allVisibleFrames.count > 1 else { return false }
        for other in allVisibleFrames {
            if abs(other.minX - visibleFrame.minX) < 0.5 &&
                abs(other.minY - visibleFrame.minY) < 0.5 &&
                abs(other.width - visibleFrame.width) < 0.5 &&
                abs(other.height - visibleFrame.height) < 0.5
            {
                continue
            }
            switch edge {
            case .left:
                let overlapsY = other.maxY > visibleFrame.minY && other.minY < visibleFrame.maxY
                if overlapsY && abs(other.maxX - visibleFrame.minX) <= seamAdjacencyTolerance {
                    return true
                }
            case .right:
                let overlapsY = other.maxY > visibleFrame.minY && other.minY < visibleFrame.maxY
                if overlapsY && abs(other.minX - visibleFrame.maxX) <= seamAdjacencyTolerance {
                    return true
                }
            case .top:
                let overlapsX = other.maxX > visibleFrame.minX && other.minX < visibleFrame.maxX
                if overlapsX && abs(other.minY - visibleFrame.maxY) <= seamAdjacencyTolerance {
                    return true
                }
            case .bottom:
                let overlapsX = other.maxX > visibleFrame.minX && other.minX < visibleFrame.maxX
                if overlapsX && abs(other.maxY - visibleFrame.minY) <= seamAdjacencyTolerance {
                    return true
                }
            case .none:
                break
            }
        }
        return false
    }

    private static func clampedAxis(
        _ value: CGFloat,
        minValue: CGFloat,
        maxValue: CGFloat,
        fallback: CGFloat
    ) -> CGFloat {
        if minValue <= maxValue {
            return min(maxValue, max(minValue, value))
        }
        return fallback
    }

    private static func clampedCenter(
        _ value: CGFloat,
        minValue: CGFloat,
        maxValue: CGFloat
    ) -> CGFloat {
        if minValue <= maxValue {
            return min(maxValue, max(minValue, value))
        }
        return (minValue + maxValue) / 2
    }

    /// 将 AppKit 屏幕坐标矩形转换为 canvasFrame 内的 SwiftUI 左上局部坐标矩形
    public static func localCurtainRect(_ rect: CGRect, in canvasFrame: CGRect) -> CGRect {
        CGRect(
            x: rect.minX - canvasFrame.minX,
            y: canvasFrame.maxY - rect.maxY,
            width: rect.width,
            height: rect.height
        )
    }

    /// 机械卷帘门两段非对称几何插值结果
    public struct FloatingCurtainSnapshot: Equatable, Sendable {
        public let frame: CGRect
        public let widthProgress: CGFloat
        public let heightProgress: CGFloat

        public init(frame: CGRect, widthProgress: CGFloat, heightProgress: CGFloat) {
            self.frame = frame
            self.widthProgress = widthProgress
            self.heightProgress = heightProgress
        }
    }

    /// 计算展开/收起在 progress ∈ [0, 1]（0 = 静默长条，1 = 完整展开抽屉）处的同步一体插值几何（与灵动岛同源，宽高同步随原生弹簧曲线形变）：
    public static func curtainSnapshot(
        barRect: CGRect,
        expandedRect: CGRect,
        progress: CGFloat,
        isCollapsing: Bool
    ) -> FloatingCurtainSnapshot {
        let p = min(1, max(0, progress))
        let x = barRect.minX + (expandedRect.minX - barRect.minX) * p
        let w = barRect.width + (expandedRect.width - barRect.width) * p
        let y = barRect.minY + (expandedRect.minY - barRect.minY) * p
        let h = barRect.height + (expandedRect.height - barRect.height) * p

        return FloatingCurtainSnapshot(
            frame: CGRect(x: x, y: y, width: w, height: h),
            widthProgress: p,
            heightProgress: p
        )
    }

    public static func frameFromSavedRecord(
        _ record: FloatingWindowDisplayFrameRecord,
        size: CGSize,
        in visibleFrame: CGRect
    ) -> CGRect {
        let raw = CGRect(
            x: CGFloat(record.x),
            y: CGFloat(record.topY) - size.height,
            width: size.width,
            height: size.height
        )
        return clampedFrame(raw, in: visibleFrame)
    }

    public static func loadSavedFrames(from defaults: UserDefaults) -> [String: FloatingWindowDisplayFrameRecord] {
        guard let data = defaults.data(forKey: VigilPreferenceKeys.floatingWindowFrameByDisplay),
              let decoded = try? JSONDecoder().decode([String: FloatingWindowDisplayFrameRecord].self, from: data)
        else {
            return [:]
        }
        return decoded
    }

    public static func saveFrame(
        _ record: FloatingWindowDisplayFrameRecord,
        forDisplayKey key: String,
        to defaults: UserDefaults
    ) {
        var all = loadSavedFrames(from: defaults)
        all[key] = record
        if let data = try? JSONEncoder().encode(all) {
            defaults.set(data, forKey: VigilPreferenceKeys.floatingWindowFrameByDisplay)
        }
    }

    public static func clearSavedFrames(in defaults: UserDefaults) {
        defaults.removeObject(forKey: VigilPreferenceKeys.floatingWindowFrameByDisplay)
    }
}
