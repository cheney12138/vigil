import AppKit
import CoreGraphics
import Foundation

// MARK: - Window Preference Keys

/// 灵动岛窗口行为独立偏好键（与 `UserDefaults.standard` 联动，后续可直接接入设置页）。
public enum VigilWindowPreferenceKeys {
    /// 进入全屏应用时自动隐藏折叠态灵动岛（默认 `false`，保持老用户既有可见性习惯）。
    public static let hideInFullscreen = "vigil.hideInFullscreen"
    /// 外接无刘海屏自动避让系统/第三方菜单栏状态图标（默认 `true`）。
    public static let menuBarIconAvoidance = "vigil.menuBarIconAvoidance"

    public static func isHideInFullscreenEnabled(defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: hideInFullscreen) as? Bool ?? false
    }

    public static func isMenuBarIconAvoidanceEnabled(defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: menuBarIconAvoidance) as? Bool ?? true
    }
}

// MARK: - Menu Bar Icon Avoidance

/// 外接无刘海屏菜单栏状态图标动态避让计算器。
///
/// 免权限读取 `CGWindowListCopyWindowInfo` 中 `layer == 25` 的状态栏图标窗口区间，
/// 仅在无刘海屏上计算最小水平避让偏移，避免灵动岛遮挡 Bartender / iStat Menus 等状态栏图标。
public enum MenuBarIconAvoidance {

    /// macOS `NSStatusItem` / 控制中心图标所在窗口层级。
    public static let statusBarWindowLayer = 25
    /// 最大允许偏移占屏幕宽度的比例，避免状态栏极度拥挤时把岛挤到角落。
    public static let defaultMaxShiftFraction: CGFloat = 0.25
    /// 灵动岛边缘与相邻状态栏图标及屏幕左右边界保留的呼吸间距（pt）。
    public static let defaultMargin: CGFloat = 8

    /// 纯计算：给定屏幕矩形、居中 X、药丸宽度及菜单栏图标 X 区间，返回水平偏移 `dx`。
    ///
    /// - 若居中位置 `[centeredOriginX - margin, centeredOriginX + pillWidth + margin]` 未与任何状态栏图标区间重叠，返回 `0`；
    /// - 否则在 `±screenFrame.width * maxShiftFraction` 范围内寻找距离居中点最近、
    ///   不与图标区间重叠且留在屏幕内的空隙，返回 `dx`；若无合适空隙返回 `0`。
    public static func computeHorizontalShift(
        screenFrame: CGRect,
        centeredOriginX: CGFloat,
        pillWidth: CGFloat,
        iconIntervals: [ClosedRange<CGFloat>],
        maxShiftFraction: CGFloat = defaultMaxShiftFraction,
        margin: CGFloat = defaultMargin
    ) -> CGFloat {
        guard screenFrame.width > 0, pillWidth > 0, !iconIntervals.isEmpty else { return 0 }

        let sanitizedMargin = max(0, margin)
        let maxShift = max(0, screenFrame.width * max(0, maxShiftFraction))
        let validIntervals = iconIntervals.filter { $0.upperBound > $0.lowerBound }
        guard !validIntervals.isEmpty else { return 0 }

        let merged = mergeIntervals(validIntervals)

        guard overlapsAny(
            originX: centeredOriginX,
            pillWidth: pillWidth,
            margin: sanitizedMargin,
            intervals: merged
        ) else {
            return 0
        }

        let minAllowedX = screenFrame.minX + sanitizedMargin
        let maxAllowedX = screenFrame.maxX - pillWidth - sanitizedMargin
        guard minAllowedX <= maxAllowedX else { return 0 }

        var candidates: [CGFloat] = []
        candidates.reserveCapacity(merged.count * 2)
        for interval in merged {
            candidates.append(interval.lowerBound - sanitizedMargin - pillWidth)
            candidates.append(interval.upperBound + sanitizedMargin)
        }

        var bestX: CGFloat?
        var bestDistance = CGFloat.greatestFiniteMagnitude

        for candidateX in candidates {
            guard candidateX >= minAllowedX, candidateX <= maxAllowedX else { continue }
            let distance = abs(candidateX - centeredOriginX)
            guard distance <= maxShift else { continue }
            guard !overlapsAny(
                originX: candidateX,
                pillWidth: pillWidth,
                margin: sanitizedMargin,
                intervals: merged
            ) else {
                continue
            }

            if distance < bestDistance {
                bestDistance = distance
                bestX = candidateX
            }
        }

        guard let bestX else { return 0 }
        return bestX - centeredOriginX
    }

    /// 免权限查询指定屏幕顶部菜单栏中的状态栏图标 X 区间（AppKit 坐标）。
    @MainActor
    public static func queryMenuBarIconIntervals(
        on screen: NSScreen,
        excludingPid: pid_t = ProcessInfo.processInfo.processIdentifier
    ) -> [ClosedRange<CGFloat>] {
        guard let primary = NSScreen.screens.first else { return [] }
        guard let windowInfo = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return []
        }

        return extractMenuBarIconIntervals(
            from: windowInfo,
            screenFrame: screen.frame,
            visibleFrame: screen.visibleFrame,
            primaryScreenMaxY: primary.frame.maxY,
            systemMenuBarThickness: NSStatusBar.system.thickness,
            excludingPid: excludingPid
        )
    }

    /// 从窗口字典列表提取落入目标屏幕菜单栏区域的图标 X 区间（纯函数，便于单测）。
    static func extractMenuBarIconIntervals(
        from windowInfo: [[String: Any]],
        screenFrame: CGRect,
        visibleFrame: CGRect,
        primaryScreenMaxY: CGFloat,
        systemMenuBarThickness: CGFloat,
        excludingPid: pid_t
    ) -> [ClosedRange<CGFloat>] {
        let menuBarHeight = max(systemMenuBarThickness, screenFrame.maxY - visibleFrame.maxY)
        let menuBarTopY = screenFrame.maxY
        let menuBarBottomY = menuBarTopY - menuBarHeight

        var intervals: [ClosedRange<CGFloat>] = []
        for info in windowInfo {
            guard let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  layer == statusBarWindowLayer,
                  let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  ownerPid != excludingPid else { continue }

            if let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0.01 {
                continue
            }

            guard let cgBounds = parseCGRect(info[kCGWindowBounds as String]),
                  cgBounds.width > 0,
                  cgBounds.height > 0,
                  cgBounds.height <= menuBarHeight + 8 else { continue }

            let appKitMaxY = primaryScreenMaxY - cgBounds.minY
            guard appKitMaxY <= menuBarTopY + 2,
                  appKitMaxY >= menuBarBottomY - 2 else { continue }

            let minX = cgBounds.minX
            let maxX = cgBounds.maxX
            guard maxX > screenFrame.minX, minX < screenFrame.maxX else { continue }

            let clampedMinX = max(minX, screenFrame.minX)
            let clampedMaxX = min(maxX, screenFrame.maxX)
            if clampedMaxX > clampedMinX {
                intervals.append(clampedMinX...clampedMaxX)
            }
        }
        return intervals
    }

    static func parseCGRect(_ value: Any?) -> CGRect? {
        guard let dict = value as? [String: Any],
              let x = (dict["X"] as? NSNumber)?.doubleValue,
              let y = (dict["Y"] as? NSNumber)?.doubleValue,
              let width = (dict["Width"] as? NSNumber)?.doubleValue,
              let height = (dict["Height"] as? NSNumber)?.doubleValue else {
            return nil
        }
        return CGRect(x: x, y: y, width: width, height: height)
    }

    private static func mergeIntervals(_ intervals: [ClosedRange<CGFloat>]) -> [ClosedRange<CGFloat>] {
        let sorted = intervals.sorted { $0.lowerBound < $1.lowerBound }
        var merged: [ClosedRange<CGFloat>] = [sorted[0]]
        for range in sorted.dropFirst() {
            let last = merged[merged.count - 1]
            if range.lowerBound <= last.upperBound {
                merged[merged.count - 1] = last.lowerBound...max(last.upperBound, range.upperBound)
            } else {
                merged.append(range)
            }
        }
        return merged
    }

    private static func overlapsAny(
        originX: CGFloat,
        pillWidth: CGFloat,
        margin: CGFloat,
        intervals: [ClosedRange<CGFloat>]
    ) -> Bool {
        let left = originX - margin
        let right = originX + pillWidth + margin
        return intervals.contains { interval in
            right > interval.lowerBound && left < interval.upperBound
        }
    }
}

// MARK: - Fullscreen App Detector

/// 全屏应用探测器：免权限读取在屏普通窗口，判断目标屏幕是否被全屏应用完全覆盖。
public enum FullscreenAppDetector {

    private static let excludedOwnerNames: Set<String> = [
        "Dock",
        "Window Server",
        "WindowServer",
        "Wallpaper"
    ]

    /// 判断 `screen` 当前是否存在其他应用的在屏全屏窗口（排除自身进程与 Finder Desktop）。
    @MainActor
    public static func isFullscreenActive(
        on screen: NSScreen,
        excludingPid: pid_t = ProcessInfo.processInfo.processIdentifier
    ) -> Bool {
        guard let primary = NSScreen.screens.first else { return false }
        guard let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return false
        }

        return containsFullscreenWindow(
            in: windowList,
            screenFrame: screen.frame,
            primaryScreenMaxY: primary.frame.maxY,
            excludingPid: excludingPid
        )
    }

    /// 纯判定逻辑：从 `CGWindowListCopyWindowInfo` 格式数组检查是否存在覆盖 `screenFrame` 的全屏窗口。
    static func containsFullscreenWindow(
        in windowList: [[String: Any]],
        screenFrame: CGRect,
        primaryScreenMaxY: CGFloat,
        excludingPid: pid_t,
        tolerance: CGFloat = 2
    ) -> Bool {
        guard screenFrame.width > 0, screenFrame.height > 0 else { return false }

        for info in windowList {
            guard let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  layer == 0,
                  let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  ownerPid != excludingPid else { continue }

            if let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0.01 {
                continue
            }

            let ownerName = info[kCGWindowOwnerName as String] as? String ?? ""
            if excludedOwnerNames.contains(ownerName) {
                continue
            }

            let windowName = info[kCGWindowName as String] as? String ?? ""
            if (ownerName == "Finder" || ownerName == "访达")
                && (windowName == "Desktop" || windowName == "桌面") {
                continue
            }

            guard let cgBounds = MenuBarIconAvoidance.parseCGRect(info[kCGWindowBounds as String]) else {
                continue
            }

            let appKitMaxY = primaryScreenMaxY - cgBounds.minY
            let appKitFrame = CGRect(
                x: cgBounds.minX,
                y: appKitMaxY - cgBounds.height,
                width: cgBounds.width,
                height: cgBounds.height
            )

            if isFullscreenWindowFrame(appKitFrame, covering: screenFrame, tolerance: tolerance) {
                return true
            }
        }

        return false
    }

    /// 判断 AppKit 坐标下的窗口 bounds 是否几乎完全覆盖 `screenFrame`（包含顶部菜单栏以上区域）。
    public static func isFullscreenWindowFrame(
        _ windowFrame: CGRect,
        covering screenFrame: CGRect,
        tolerance: CGFloat = 2
    ) -> Bool {
        windowFrame.width >= screenFrame.width - tolerance
            && windowFrame.height >= screenFrame.height - tolerance
            && windowFrame.minX <= screenFrame.minX + tolerance
            && windowFrame.maxX >= screenFrame.maxX - tolerance
            && windowFrame.minY <= screenFrame.minY + tolerance
            && windowFrame.maxY >= screenFrame.maxY - tolerance
    }
}
