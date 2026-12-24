import AppKit
import Foundation

// ============================================================================
// FloatingWindowGeometry — pure geometry & per-display persistence for
// floating window / WindowShade bar mode (AppKit bottom-left coordinates).
// ============================================================================

public struct FloatingWindowDisplayFrameRecord: Codable, Equatable, Sendable {
    public var x: Double
    public var topY: Double
    public var isShaded: Bool

    public init(x: Double, topY: Double, isShaded: Bool) {
        self.x = x
        self.topY = topY
        self.isShaded = isShaded
    }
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
    public static let silentBarWidth: CGFloat = 352
    public static let silentBarHeight: CGFloat = 34
    public static let cornerRadiusExpanded: CGFloat = 16
    public static let cornerRadiusBar: CGFloat = 17
    public static let safeEdgeMargin: CGFloat = 8
    public static let magneticSnapThreshold: CGFloat = 16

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

    public static func computeTransitionFrame(
        current: CGRect,
        targetSize: CGSize,
        visibleFrame: CGRect,
        isShadingToBar: Bool,
        savedPrePushTopY: CGFloat?
    ) -> FloatingWindowTransitionResult {
        let safeMargin = safeEdgeMargin
        let targetWidth = max(0, targetSize.width)
        let targetHeight = max(0, targetSize.height)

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
        let clampedX: CGFloat
        if minAllowedX <= maxAllowedX {
            clampedX = min(maxAllowedX, max(minAllowedX, rawX))
        } else {
            clampedX = visibleFrame.midX - targetWidth / 2
        }

        let minAllowedY = visibleFrame.minY + safeMargin
        let maxAllowedY = visibleFrame.maxY - safeMargin - targetHeight

        if isShadingToBar {
            let targetTopY = savedPrePushTopY ?? current.maxY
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
            let desiredTopY = current.maxY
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
                        pushedUpFromTopY: savedPrePushTopY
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
