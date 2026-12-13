import AppKit
import CoreGraphics
import Foundation

// ============================================================================
// SoundManager — 克制事件音效、场景自动静音与冷却防抖引擎
// ----------------------------------------------------------------------------
// 1. 使用 macOS 系统原生柔和音效（Glass / Pop / Basso），不附带冗余音频资源。
// 2. 通过 `SceneMuteMonitor` 零权限监听锁屏 / 屏保 / 息屏状态，结合夜间勿扰时段、
//    系统启动 180 秒静默保护与 60 秒告警防抖，避免在会议室或夜间打扰用户。
// ============================================================================

/// 音效独立 `UserDefaults` Key 命名空间（便于后续接入 `SettingsView` 与 `PulseStore`）。
public enum VigilSoundPreferenceKeys {
    public static let enabled = "vigil.sound.enabled"
    public static let volume = "vigil.sound.volume"
    public static let approvalEnabled = "vigil.sound.event.approval"
    public static let completionEnabled = "vigil.sound.event.completion"
    public static let alertEnabled = "vigil.sound.event.alert"
    public static let muteWhenAway = "vigil.sound.muteWhenAway"
    public static let quietHoursEnabled = "vigil.sound.quietHoursEnabled"
    public static let quietHoursStartMinutes = "vigil.sound.quietHoursStartMinutes"
    public static let quietHoursEndMinutes = "vigil.sound.quietHoursEndMinutes"
    public static let bootGraceSeconds = "vigil.sound.bootGraceSeconds"

    public static func eventEnabledKey(for event: VigilSoundEvent) -> String {
        switch event {
        case .approval: return approvalEnabled
        case .completion: return completionEnabled
        case .alert: return alertEnabled
        }
    }
}

/// 音效默认配置值。
public enum VigilSoundDefaults {
    public static let enabled = true
    public static let volume: Float = 0.65
    public static let muteWhenAway = true
    public static let quietHoursEnabled = false
    public static let quietHoursStartMinutes = 23 * 60
    public static let quietHoursEndMinutes = 8 * 60
    public static let bootGraceSeconds: TimeInterval = 180
    public static let alertCooldownSeconds: TimeInterval = 60
}

/// 触发提示音的事件类型。
public enum VigilSoundEvent: String, CaseIterable, Identifiable, Codable, Sendable {
    case approval
    case completion
    case alert

    public var id: String { rawValue }

    /// 对应 `/System/Library/Sounds` 中的系统音效名。
    public var systemSoundName: String {
        switch self {
        case .approval: return "Glass"
        case .completion: return "Pop"
        case .alert: return "Basso"
        }
    }

    public var title: String {
        switch self {
        case .approval: return "待审批 / 待回答"
        case .completion: return "任务完成"
        case .alert: return "规则拦截 / 卡住 / 报错"
        }
    }

    public var preferenceKey: String {
        VigilSoundPreferenceKeys.eventEnabledKey(for: self)
    }

    /// 同类事件最短冷却时间（秒）。告警默认 60 秒防抖，避免连续报错连环响。
    public var cooldownSeconds: TimeInterval {
        switch self {
        case .alert: return VigilSoundDefaults.alertCooldownSeconds
        case .approval, .completion: return 0
        }
    }
}

/// 屏幕/会话静默状态机：独立追踪锁屏、屏保、息屏，防止乱序解锁导致漏清或误放音。
public struct VigilSceneMuteState: Equatable, Sendable {
    public enum Signal: Equatable, Sendable {
        case screenLocked
        case screenUnlocked
        case screensaverStarted
        case screensaverStopped
        case displaysSlept
        case displaysWoke
    }

    public private(set) var screenLocked = false
    public private(set) var screensaverRunning = false
    public private(set) var displaysAsleep = false

    public init() {}

    public var isQuiet: Bool {
        screenLocked || screensaverRunning || displaysAsleep
    }

    /// 应用一条系统信号，返回 `isQuiet` 是否发生变化。
    @discardableResult
    public mutating func apply(_ signal: Signal) -> Bool {
        let previous = isQuiet
        switch signal {
        case .screenLocked:
            screenLocked = true
        case .screenUnlocked:
            // 能成功解锁说明用户已在亮屏桌面操作，一并清理可能漏掉的屏保/息屏标志。
            screenLocked = false
            screensaverRunning = false
            displaysAsleep = false
        case .screensaverStarted:
            screensaverRunning = true
        case .screensaverStopped:
            screensaverRunning = false
        case .displaysSlept:
            displaysAsleep = true
        case .displaysWoke:
            displaysAsleep = false
        }
        return previous != isQuiet
    }
}

/// 纯函数静音策略判定器。
public enum VigilSoundGate {
    /// 判定当前分钟数（0..<1440）是否落在 `[start, end)` 勿扰区间内。
    /// 支持跨午夜区间（例如 `23:00`–`08:00`，即 `1380`–`480`）；`start == end` 视为关闭，避免全天误静音。
    public static func isInQuietHours(minutesSinceMidnight: Int, start: Int, end: Int) -> Bool {
        let normalizedStart = ((start % 1440) + 1440) % 1440
        let normalizedEnd = ((end % 1440) + 1440) % 1440
        guard normalizedStart != normalizedEnd else { return false }

        let m = ((minutesSinceMidnight % 1440) + 1440) % 1440
        if normalizedStart < normalizedEnd {
            return m >= normalizedStart && m < normalizedEnd
        }
        return m >= normalizedStart || m < normalizedEnd
    }

    /// 综合判断是否应当静音本次事件音效。
    public static func shouldMute(
        event: VigilSoundEvent,
        masterEnabled: Bool = true,
        eventEnabled: Bool = true,
        isSceneQuiet: Bool = false,
        quietHoursEnabled: Bool = false,
        quietStartMinutes: Int = VigilSoundDefaults.quietHoursStartMinutes,
        quietEndMinutes: Int = VigilSoundDefaults.quietHoursEndMinutes,
        currentMinutesSinceMidnight: Int = 12 * 60,
        systemUptimeSeconds: TimeInterval = 3600,
        bootGraceSeconds: TimeInterval = VigilSoundDefaults.bootGraceSeconds,
        lastPlayedAt: Date? = nil,
        now: Date = Date(),
        debounceWindowSeconds: TimeInterval? = nil,
        ignoreDebounce: Bool = false
    ) -> Bool {
        guard masterEnabled, eventEnabled else { return true }
        if isSceneQuiet { return true }

        if bootGraceSeconds > 0, systemUptimeSeconds < bootGraceSeconds {
            return true
        }

        if quietHoursEnabled,
           isInQuietHours(
               minutesSinceMidnight: currentMinutesSinceMidnight,
               start: quietStartMinutes,
               end: quietEndMinutes
           ) {
            return true
        }

        if !ignoreDebounce {
            let cooldown = debounceWindowSeconds ?? event.cooldownSeconds
            if cooldown > 0, let lastPlayedAt, now.timeIntervalSince(lastPlayedAt) < cooldown {
                return true
            }
        }

        return false
    }
}

/// 监听系统通知以零权限追踪「锁屏 / 屏保 / 息屏」状态。
@MainActor
public final class SceneMuteMonitor: NSObject {
    public static let shared = SceneMuteMonitor()

    public nonisolated static let distributedSignals: [String: VigilSceneMuteState.Signal] = [
        "com.apple.screenIsLocked": .screenLocked,
        "com.apple.screenIsUnlocked": .screenUnlocked,
        "com.apple.screensaver.didstart": .screensaverStarted,
        "com.apple.screensaver.didstop": .screensaverStopped,
    ]

    public nonisolated static let workspaceSignals: [(Notification.Name, VigilSceneMuteState.Signal)] = [
        (NSWorkspace.screensDidSleepNotification, .displaysSlept),
        (NSWorkspace.screensDidWakeNotification, .displaysWoke),
        (NSWorkspace.sessionDidResignActiveNotification, .screenLocked),
        (NSWorkspace.sessionDidBecomeActiveNotification, .screenUnlocked),
    ]

    private var tracked = VigilSceneMuteState()
    private var isStarted = false
    private nonisolated(unsafe) var workspaceTokens: [NSObjectProtocol] = []

    /// 测试或外部探测用锁屏探针；`start()` 时默认注入 `CGSessionCopyCurrentDictionary` 探测。
    public var lockProbe: (() -> Bool?)?
    public var onQuietChanged: ((Bool) -> Void)?
    public var onPresenceSignalChanged: ((VigilSceneMuteState) -> Void)?

    public override init() {
        super.init()
    }

    public var state: VigilSceneMuteState {
        reconcileLock()
        return tracked
    }

    public var isQuietScene: Bool {
        state.isQuiet
    }

    public func start() {
        guard !isStarted else { return }
        isStarted = true
        if lockProbe == nil {
            lockProbe = Self.systemScreenLocked
        }

        let distributed = DistributedNotificationCenter.default()
        for name in Self.distributedSignals.keys {
            distributed.addObserver(
                self,
                selector: #selector(handleDistributedNotification(_:)),
                name: Notification.Name(name),
                object: nil,
                suspensionBehavior: .deliverImmediately
            )
        }

        let workspace = NSWorkspace.shared.notificationCenter
        for (name, signal) in Self.workspaceSignals {
            let token = workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.apply(signal)
                }
            }
            workspaceTokens.append(token)
        }

        reconcileLock()
    }

    public func stop() {
        guard isStarted else { return }
        isStarted = false
        DistributedNotificationCenter.default().removeObserver(self)
        let workspace = NSWorkspace.shared.notificationCenter
        for token in workspaceTokens {
            workspace.removeObserver(token)
        }
        workspaceTokens.removeAll()
    }

    public func apply(_ signal: VigilSceneMuteState.Signal) {
        let previous = tracked
        let quietChanged = tracked.apply(signal)
        if quietChanged {
            onQuietChanged?(tracked.isQuiet)
        }
        if tracked != previous {
            onPresenceSignalChanged?(tracked)
        }
    }

    public func resetForTesting() {
        tracked = VigilSceneMuteState()
        lockProbe = nil
        onQuietChanged = nil
        onPresenceSignalChanged = nil
    }

    /// 零权限探测当前系统距离上次用户键鼠输入经过的秒数。
    /// 注意：CoreGraphics 中必须传 `kCGAnyInputEventType` (`~0`) 而非 `.null`，否则会返回开机至今的秒数。
    public nonisolated static func systemIdleSeconds() -> Double {
        guard let anyInputEventType = CGEventType(rawValue: ~0) else { return 0 }
        let sec = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInputEventType)
        return sec.isFinite && sec >= 0 ? sec : 0
    }

    /// 根据屏幕/锁屏/屏保信号与系统空闲秒数计算离桌状态（"active" | "idle" | "away"）。
    public nonisolated static func computePresenceState(
        screenLocked: Bool,
        displaysAsleep: Bool,
        screensaverRunning: Bool,
        idleSeconds: Double,
        awayThresholdSec: Double = 300
    ) -> String {
        if screenLocked || displaysAsleep || screensaverRunning {
            return "away"
        }
        let effectiveAwayThreshold = max(30, awayThresholdSec)
        let effectiveIdle = idleSeconds.isFinite && idleSeconds >= 0 ? idleSeconds : 0
        if effectiveIdle >= effectiveAwayThreshold {
            return "away"
        }
        let idleThreshold = max(15, floor(effectiveAwayThreshold / 3))
        if effectiveIdle >= idleThreshold {
            return "idle"
        }
        return "active"
    }

    /// 零权限探测当前登录会话是否处于锁屏或切走控制台状态。
    public nonisolated static func systemScreenLocked() -> Bool? {
        screenLocked(fromSession: CGSessionCopyCurrentDictionary() as? [String: Any])
    }

    public nonisolated static func screenLocked(fromSession session: [String: Any]?) -> Bool? {
        guard let session else { return nil }
        let locked = (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false
        let onConsole = (session["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue ?? true
        return locked || !onConsole
    }

    private func reconcileLock() {
        let previous = tracked
        guard let locked = lockProbe?(),
              locked != tracked.screenLocked else {
            return
        }
        let quietChanged = tracked.apply(locked ? .screenLocked : .screenUnlocked)
        let nextState = tracked
        guard quietChanged || nextState != previous else { return }
        let quiet = nextState.isQuiet
        Task { @MainActor [weak self] in
            guard let self else { return }
            if quietChanged, self.tracked.isQuiet == quiet {
                self.onQuietChanged?(quiet)
            }
            if self.tracked != previous {
                self.onPresenceSignalChanged?(self.tracked)
            }
        }
    }

    @objc private nonisolated func handleDistributedNotification(_ note: Notification) {
        guard let signal = Self.distributedSignals[note.name.rawValue] else { return }
        if Thread.isMainThread {
            MainActor.assumeIsolated { self.apply(signal) }
        } else {
            Task { @MainActor [weak self] in
                self?.apply(signal)
            }
        }
    }

    deinit {
        DistributedNotificationCenter.default().removeObserver(self)
        let workspace = NSWorkspace.shared.notificationCenter
        for token in workspaceTokens {
            workspace.removeObserver(token)
        }
        workspaceTokens.removeAll()
    }
}

/// Vigil 克制事件音效管理器。
@MainActor
public final class VigilSoundManager {
    public static let shared = VigilSoundManager()

    public let sceneMonitor: SceneMuteMonitor
    private let userDefaults: UserDefaults
    private let uptimeProvider: () -> TimeInterval
    private let nowProvider: () -> Date

    private var lastPlayedByEvent: [VigilSoundEvent: Date] = [:]

    /// 测试用回调槽：注入后替代真实 `NSSound` 播放，仍完整经过 `VigilSoundGate` 判定。
    public var playSink: ((VigilSoundEvent, Float) -> Void)?

    public init(
        userDefaults: UserDefaults = .standard,
        sceneMonitor: SceneMuteMonitor? = nil,
        uptimeProvider: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        nowProvider: @escaping () -> Date = { Date() }
    ) {
        self.userDefaults = userDefaults
        self.sceneMonitor = sceneMonitor ?? .shared
        self.uptimeProvider = uptimeProvider
        self.nowProvider = nowProvider
    }

    public func startMonitoring() {
        sceneMonitor.start()
    }

    public func stopMonitoring() {
        sceneMonitor.stop()
    }

    public func resetDebounce() {
        lastPlayedByEvent.removeAll()
    }

    /// 按策略播放事件音效；命中锁屏/勿扰/刚开机 180s / 告警 60s 冷却时静默跳过。
    public func play(_ event: VigilSoundEvent, ignoreDebounce: Bool = false) {
        let now = nowProvider()
        let calendar = Calendar.current
        let comps = calendar.dateComponents([.hour, .minute], from: now)
        let minutesNow = (comps.hour ?? 0) * 60 + (comps.minute ?? 0)

        let masterEnabled = boolPreference(
            VigilSoundPreferenceKeys.enabled,
            default: VigilSoundDefaults.enabled
        )
        let eventEnabled = boolPreference(event.preferenceKey, default: true)
        let muteWhenAway = boolPreference(
            VigilSoundPreferenceKeys.muteWhenAway,
            default: VigilSoundDefaults.muteWhenAway
        )
        let quietEnabled = boolPreference(
            VigilSoundPreferenceKeys.quietHoursEnabled,
            default: VigilSoundDefaults.quietHoursEnabled
        )
        let quietStart = intPreference(
            VigilSoundPreferenceKeys.quietHoursStartMinutes,
            default: VigilSoundDefaults.quietHoursStartMinutes
        )
        let quietEnd = intPreference(
            VigilSoundPreferenceKeys.quietHoursEndMinutes,
            default: VigilSoundDefaults.quietHoursEndMinutes
        )
        let bootGrace = doublePreference(
            VigilSoundPreferenceKeys.bootGraceSeconds,
            default: VigilSoundDefaults.bootGraceSeconds
        )

        let muted = VigilSoundGate.shouldMute(
            event: event,
            masterEnabled: masterEnabled,
            eventEnabled: eventEnabled,
            isSceneQuiet: muteWhenAway && sceneMonitor.isQuietScene,
            quietHoursEnabled: quietEnabled,
            quietStartMinutes: quietStart,
            quietEndMinutes: quietEnd,
            currentMinutesSinceMidnight: minutesNow,
            systemUptimeSeconds: uptimeProvider(),
            bootGraceSeconds: bootGrace,
            lastPlayedAt: lastPlayedByEvent[event],
            now: now,
            ignoreDebounce: ignoreDebounce
        )
        guard !muted else { return }

        lastPlayedByEvent[event] = now
        emitSound(event)
    }

    /// 设置页试听：忽略勿扰、场景静音、开机保护与防抖限制。
    public func preview(_ event: VigilSoundEvent) {
        emitSound(event)
    }

    private func emitSound(_ event: VigilSoundEvent) {
        let volume = configuredVolume()
        if let playSink {
            playSink(event, volume)
            return
        }
        guard let sound = NSSound(named: NSSound.Name(event.systemSoundName)) else {
            NSSound.beep()
            return
        }
        if sound.isPlaying {
            sound.stop()
        }
        sound.volume = volume
        sound.play()
    }

    private func configuredVolume() -> Float {
        let raw: Float
        if userDefaults.object(forKey: VigilSoundPreferenceKeys.volume) != nil {
            raw = Float(userDefaults.double(forKey: VigilSoundPreferenceKeys.volume))
        } else {
            raw = VigilSoundDefaults.volume
        }
        return min(max(raw, 0), 1)
    }

    private func boolPreference(_ key: String, default fallback: Bool) -> Bool {
        userDefaults.object(forKey: key) as? Bool ?? fallback
    }

    private func intPreference(_ key: String, default fallback: Int) -> Int {
        userDefaults.object(forKey: key) == nil ? fallback : userDefaults.integer(forKey: key)
    }

    private func doublePreference(_ key: String, default fallback: Double) -> Double {
        userDefaults.object(forKey: key) == nil ? fallback : userDefaults.double(forKey: key)
    }
}
