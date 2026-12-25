import AppKit
import CoreGraphics
import Foundation

// ============================================================================
// TrackpadGestureSuppressionGuard — 多指手势与系统 Exposé/显示桌面/启动台防误触守卫
//
// 解决场景：
//   - 五指张开（显示桌面）/ 五指收拢（启动台）/ 四指切屏过程中，尤其叠加「三指拖移」
//     (TrackpadThreeFingerDrag) 时，触控板手指分时落掌常伴随短暂鼠标位移、合成
//     leftMouseDown/leftMouseUp 或 Exposé 窗口扫过，导致侧壁磁条/悬浮条/刘海被误触唤起。
//
// 设计原则：
//   - 零轮询：平时仅依赖轻量事件驱动 monitor；Dock 系统层检测仅在即将触发唤起瞬间按需执行；
//   - 不误伤正常双指滚动：普通 begin/endGesture 结束后仅保留 160ms 极短悬停消抖，不阻塞点击；
//     明确捏合/轻扫/旋转/切屏手势与系统 Dock 全屏浮层才启用 450ms 完整冷却期；
//   - 核心判定全部纯函数化，支持确定性单测覆盖。
// ============================================================================

struct TrackpadGestureSuppressionState: Equatable, Sendable {
    static let specificGestureCooldown: CFAbsoluteTime = 0.45
    static let genericGestureHoverSettleCooldown: CFAbsoluteTime = 0.16
    static let activeGestureMaxDuration: CFAbsoluteTime = 1.50

    var isGenericGestureActive: Bool = false
    var genericGestureStartedAt: CFAbsoluteTime = 0
    var lastGenericGestureEndedAt: CFAbsoluteTime = 0
    var lastSpecificGestureAt: CFAbsoluteTime = 0

    mutating func recordBeginGesture(at now: CFAbsoluteTime) {
        isGenericGestureActive = true
        genericGestureStartedAt = now
    }

    mutating func recordEndGesture(at now: CFAbsoluteTime) {
        isGenericGestureActive = false
        lastGenericGestureEndedAt = now
    }

    mutating func recordSpecificGesture(at now: CFAbsoluteTime) {
        lastSpecificGestureAt = now
    }

    mutating func reset() {
        isGenericGestureActive = false
        genericGestureStartedAt = 0
        lastGenericGestureEndedAt = 0
        lastSpecificGestureAt = 0
    }

    private func isActiveGenericGestureValid(at now: CFAbsoluteTime) -> Bool {
        guard isGenericGestureActive else { return false }
        let elapsed = now - genericGestureStartedAt
        return elapsed >= 0 && elapsed < Self.activeGestureMaxDuration
    }

    private func isWithinSpecificCooldown(at now: CFAbsoluteTime) -> Bool {
        guard lastSpecificGestureAt > 0 else { return false }
        let elapsed = now - lastSpecificGestureAt
        return elapsed >= 0 && elapsed < Self.specificGestureCooldown
    }

    private func isWithinGenericHoverSettle(at now: CFAbsoluteTime) -> Bool {
        guard lastGenericGestureEndedAt > 0 else { return false }
        let elapsed = now - lastGenericGestureEndedAt
        return elapsed >= 0 && elapsed < Self.genericGestureHoverSettleCooldown
    }

    /// 悬停类唤起（侧壁磁条滑出、刘海悬停展开）抑制判定。
    func isHoverWakeSuppressed(at now: CFAbsoluteTime, dockOverlayActive: Bool) -> Bool {
        if dockOverlayActive { return true }
        if isWithinSpecificCooldown(at: now) { return true }
        if isActiveGenericGestureValid(at: now) { return true }
        if isWithinGenericHoverSettle(at: now) { return true }
        return false
    }

    /// 点击类唤起（长条/侧壁磁条单击或双击展开）抑制判定。
    /// 普通双指滚动结束后不阻塞正常点击；仅在多指手势进行中、明确捏合/轻扫/切屏冷却内或 Dock 系统浮层覆盖时拦截。
    func isClickWakeSuppressed(at now: CFAbsoluteTime, dockOverlayActive: Bool) -> Bool {
        if dockOverlayActive { return true }
        if isWithinSpecificCooldown(at: now) { return true }
        if isActiveGenericGestureValid(at: now) { return true }
        return false
    }
}

/// 免权限、语言无关的 Dock 系统浮层（显示桌面 / 调度中心 / 启动台）按需探测器。
enum DockSystemOverlayDetector {
    static let minimumOverlayCoverageRatio: CGFloat = 0.85

    static func isDockSystemOverlayActive(
        in windowList: [[String: Any]],
        dockPid: pid_t,
        screenFrames: [CGRect],
        primaryScreenMaxY: CGFloat
    ) -> Bool {
        guard dockPid > 0, !screenFrames.isEmpty else { return false }

        for info in windowList {
            guard let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  ownerPid == dockPid else {
                continue
            }
            guard let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  layer > 0, layer <= 25 else {
                continue
            }
            if let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0.01 {
                continue
            }
            guard let cgBounds = MenuBarIconAvoidance.parseCGRect(info[kCGWindowBounds as String]),
                  cgBounds.width > 0, cgBounds.height > 0 else {
                continue
            }
            let appKitMaxY = primaryScreenMaxY - cgBounds.minY
            let appKitFrame = CGRect(
                x: cgBounds.minX,
                y: appKitMaxY - cgBounds.height,
                width: cgBounds.width,
                height: cgBounds.height
            )
            for screenFrame in screenFrames where screenFrame.width > 0 && screenFrame.height > 0 {
                let overlap = appKitFrame.intersection(screenFrame)
                guard !overlap.isNull, !overlap.isEmpty else { continue }
                let widthRatio = overlap.width / screenFrame.width
                let heightRatio = overlap.height / screenFrame.height
                if widthRatio >= minimumOverlayCoverageRatio && heightRatio >= minimumOverlayCoverageRatio {
                    return true
                }
            }
        }
        return false
    }

    @MainActor
    static func isDockSystemOverlayActiveNow() -> Bool {
        guard !TrackpadGestureSuppressionGuard.isRunningUnderXCTest else { return false }
        guard let dockPid = NSRunningApplication
            .runningApplications(withBundleIdentifier: "com.apple.dock")
            .first?
            .processIdentifier,
            let primaryScreen = NSScreen.screens.first else {
            return false
        }
        guard let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return false
        }
        return isDockSystemOverlayActive(
            in: windowList,
            dockPid: dockPid,
            screenFrames: NSScreen.screens.map(\.frame),
            primaryScreenMaxY: primaryScreen.frame.maxY
        )
    }
}

@MainActor
final class TrackpadGestureSuppressionGuard {
    static let shared = TrackpadGestureSuppressionGuard()

    static let monitoredGestureEventMask: NSEvent.EventTypeMask = [
        .beginGesture,
        .endGesture,
        .magnify,
        .smartMagnify,
        .swipe,
        .rotate,
    ]

    static var isRunningUnderXCTest: Bool {
        let env = ProcessInfo.processInfo.environment
        return env["XCTestConfigurationFilePath"] != nil || NSClassFromString("XCTestCase") != nil
    }

    private var state = TrackpadGestureSuppressionState()
    private var observerRefCount = 0
    private var globalGestureMonitor: Any?
    private var localGestureMonitor: Any?
    private var activeSpaceObserver: NSObjectProtocol?
    private var activityObservers: [UUID: @MainActor () -> Void] = [:]

    private init() {}

    func startObserving() {
        observerRefCount += 1
        guard observerRefCount == 1 else { return }
        guard !Self.isRunningUnderXCTest else { return }
        installMonitors()
    }

    func stopObserving() {
        guard observerRefCount > 0 else { return }
        observerRefCount -= 1
        guard observerRefCount == 0 else { return }
        removeMonitors()
        state.reset()
    }

    @discardableResult
    func addGestureActivityObserver(_ handler: @escaping @MainActor () -> Void) -> UUID {
        let id = UUID()
        activityObservers[id] = handler
        return id
    }

    func removeGestureActivityObserver(_ id: UUID) {
        activityObservers.removeValue(forKey: id)
    }

    func recordGestureEvent(type: NSEvent.EventType, at now: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()) {
        switch type {
        case .beginGesture:
            state.recordBeginGesture(at: now)
            notifyGestureActivity()
        case .endGesture:
            state.recordEndGesture(at: now)
        case .magnify, .smartMagnify, .swipe, .rotate:
            state.recordSpecificGesture(at: now)
            notifyGestureActivity()
        default:
            break
        }
    }

    func recordSpaceTransition(at now: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()) {
        state.recordSpecificGesture(at: now)
        notifyGestureActivity()
    }

    func isHoverWakeSuppressed(at now: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()) -> Bool {
        if state.isHoverWakeSuppressed(at: now, dockOverlayActive: false) {
            return true
        }
        return DockSystemOverlayDetector.isDockSystemOverlayActiveNow()
    }

    func isClickWakeSuppressed(at now: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()) -> Bool {
        if state.isClickWakeSuppressed(at: now, dockOverlayActive: false) {
            return true
        }
        return DockSystemOverlayDetector.isDockSystemOverlayActiveNow()
    }

    // MARK: - Private

    private func notifyGestureActivity() {
        let handlers = Array(activityObservers.values)
        for handler in handlers {
            handler()
        }
    }

    private func installMonitors() {
        if globalGestureMonitor == nil {
            globalGestureMonitor = NSEvent.addGlobalMonitorForEvents(
                matching: Self.monitoredGestureEventMask
            ) { [weak self] event in
                let eventType = event.type
                Task { @MainActor [weak self] in
                    self?.recordGestureEvent(type: eventType)
                }
            }
        }
        if localGestureMonitor == nil {
            localGestureMonitor = NSEvent.addLocalMonitorForEvents(
                matching: Self.monitoredGestureEventMask
            ) { [weak self] event in
                let eventType = event.type
                MainActor.assumeIsolated {
                    self?.recordGestureEvent(type: eventType)
                }
                return event
            }
        }
        if activeSpaceObserver == nil {
            activeSpaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.activeSpaceDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.recordSpaceTransition()
                }
            }
        }
    }

    private func removeMonitors() {
        if let monitor = globalGestureMonitor {
            NSEvent.removeMonitor(monitor)
            globalGestureMonitor = nil
        }
        if let monitor = localGestureMonitor {
            NSEvent.removeMonitor(monitor)
            localGestureMonitor = nil
        }
        if let observer = activeSpaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            activeSpaceObserver = nil
        }
    }
}
