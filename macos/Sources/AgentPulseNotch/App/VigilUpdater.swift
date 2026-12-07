import AppKit
#if canImport(Sparkle)
import Sparkle
#endif

/// 自动更新（Sparkle 2）：统一封装后台定期检查、温和提醒委托与手动触发更新入口。
///
/// 在 SwiftPM 离线测试构建（无 Sparkle 依赖）下退化为安全的空实现，
/// 在 Xcode / `mcak` 完整构建（链接 Sparkle 2 SPM）下启用完整自动更新能力。
@MainActor
final class VigilUpdater {
    static let shared = VigilUpdater()

    private init() {}

    private var isRunningTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

#if canImport(Sparkle)
    var isSparkleAvailable: Bool { true }
    private var testFallbackAutoChecks: Bool = true

    /// 后台常驻菜单栏应用必须声明支持温和提醒，否则后台发现更新时无法正确弹出提醒窗口。
    private let gentleReminders = GentleReminderDelegate()

    private lazy var controller = SPUStandardUpdaterController(
        startingUpdater: true,
        updaterDelegate: nil,
        userDriverDelegate: gentleReminders
    )

    private var updater: SPUUpdater { controller.updater }

    func startIfNeeded() {
        guard !isRunningTests else { return }
        _ = controller
    }

    func checkForUpdates() {
        guard !isRunningTests else { return }
        NSApp.activate(ignoringOtherApps: true)
        controller.checkForUpdates(nil)
    }

    var automaticallyChecksForUpdates: Bool {
        get {
            guard !isRunningTests else { return testFallbackAutoChecks }
            return updater.automaticallyChecksForUpdates
        }
        set {
            guard !isRunningTests else {
                testFallbackAutoChecks = newValue
                return
            }
            updater.automaticallyChecksForUpdates = newValue
        }
    }

    var lastCheckDescription: String? {
        guard !isRunningTests, let date = updater.lastUpdateCheckDate else { return nil }
        let seconds = Date().timeIntervalSince(date)
        if seconds < 60 { return "刚刚检查过" }
        if seconds < 3600 { return "\(Int(seconds / 60)) 分钟前检查过" }
        if seconds < 86_400 { return "\(Int(seconds / 3600)) 小时前检查过" }
        return "\(Int(seconds / 86_400)) 天前检查过"
    }
#else
    var isSparkleAvailable: Bool { false }

    func startIfNeeded() {}

    func checkForUpdates() {}

    var automaticallyChecksForUpdates: Bool = true

    var lastCheckDescription: String? { nil }
#endif
}

#if canImport(Sparkle)
/// 不得整体标记 `@MainActor`：Objective-C 协议 `SPUStandardUserDriverDelegate` 在 Swift 并发检查下
/// 需通过 `nonisolated` 满足签名隔离约束。
private final class GentleReminderDelegate: NSObject, SPUStandardUserDriverDelegate {
    nonisolated var supportsGentleScheduledUpdateReminders: Bool { true }

    nonisolated func standardUserDriverShouldHandleShowingScheduledUpdate(
        _ update: SUAppcastItem,
        andInImmediateFocus immediateFocus: Bool
    ) -> Bool {
        true
    }

    nonisolated func standardUserDriverWillHandleShowingUpdate(
        _ handleShowingUpdate: Bool,
        forUpdate update: SUAppcastItem,
        state: SPUUserUpdateState
    ) {
        guard handleShowingUpdate else { return }
        MainActor.assumeIsolated {
            NSApp.activate(ignoringOtherApps: true)
        }
    }
}
#endif
