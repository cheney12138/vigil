import Foundation
@preconcurrency import UserNotifications

// ============================================================================
// LocalNotificationManager — macOS 原生系统通知投递与点击直达控制器
// ----------------------------------------------------------------------------
// 1. SwiftPM 单测安全：仅在运行于真实 `.app` bundle 中
//    (`Bundle.main.bundleURL.pathExtension == "app"`) 才接触 `UNUserNotificationCenter.current()`，
//    防止 `swift test` 命令行进程触发 ObjC `NSInternalInconsistencyException` 崩溃。
// 2. 通过 `LocalNotificationDelivering` 协议支持完整离线/Mock 单测。
// ============================================================================

@MainActor
public protocol LocalNotificationDelivering: AnyObject {
    func setDelegate(_ delegate: UNUserNotificationCenterDelegate?)
    func requestAuthorization(options: UNAuthorizationOptions)
    func add(_ request: UNNotificationRequest)
}

public typealias NotificationDeliveryClient = LocalNotificationDelivering

@MainActor
public final class SystemLocalNotificationDeliveryClient: LocalNotificationDelivering {
    private let isAppBundleProvider: () -> Bool

    public init(isAppBundleProvider: @escaping () -> Bool = {
        Bundle.main.bundleURL.pathExtension == "app"
    }) {
        self.isAppBundleProvider = isAppBundleProvider
    }

    private var currentCenterIfSafe: UNUserNotificationCenter? {
        guard isAppBundleProvider() else { return nil }
        return UNUserNotificationCenter.current()
    }

    public func setDelegate(_ delegate: UNUserNotificationCenterDelegate?) {
        currentCenterIfSafe?.delegate = delegate
    }

    public func requestAuthorization(options: UNAuthorizationOptions) {
        currentCenterIfSafe?.requestAuthorization(options: options) { _, _ in }
    }

    public func add(_ request: UNNotificationRequest) {
        currentCenterIfSafe?.add(request, withCompletionHandler: nil)
    }
}

@MainActor
public final class LocalNotificationManager: NSObject, UNUserNotificationCenterDelegate {
    public static let shared = LocalNotificationManager()

    public var onNotificationActivated: ((_ workspaceId: String?, _ cwd: String?, _ sessionId: String?, _ requestId: String?) -> Void)?

    private let deliveryClient: any LocalNotificationDelivering
    private var isStarted = false
    private var hasRequestedAuthorization = false

    public init(deliveryClient: (any LocalNotificationDelivering)? = nil) {
        self.deliveryClient = deliveryClient ?? SystemLocalNotificationDeliveryClient()
        super.init()
    }

    /// 注册通知中心代理；不主动弹窗打扰用户，授权延迟到首次需要投递或用户显式开启时请求。
    public func start() {
        guard !isStarted else { return }
        isStarted = true
        deliveryClient.setDelegate(self)
    }

    /// 显式请求本地系统通知权限（例如用户打开本地通知开关或首次投递前）。
    public func requestAuthorizationIfNeeded() {
        if !isStarted {
            start()
        }
        guard !hasRequestedAuthorization else { return }
        hasRequestedAuthorization = true
        deliveryClient.requestAuthorization(options: [.alert, .sound])
    }

    /// 投递一条本地系统通知，并附带 `workspaceId` / `cwd` / `requestId` 供点击后直达工作区。
    public func deliver(_ payload: LocalNotificationPayload) {
        requestAuthorizationIfNeeded()

        let content = UNMutableNotificationContent()
        content.title = payload.title
        if let subtitle = payload.subtitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !subtitle.isEmpty {
            content.subtitle = subtitle
        }
        content.body = Self.formattedBody(for: payload)
        content.sound = .default

        var userInfo: [String: String] = [
            "id": payload.id,
            "eventKind": payload.eventKind,
            "severity": payload.severity,
        ]
        if let workspaceId = payload.workspaceId, !workspaceId.isEmpty {
            userInfo["workspaceId"] = workspaceId
        }
        if let cwd = payload.cwd, !cwd.isEmpty {
            userInfo["cwd"] = cwd
        }
        if let sessionId = payload.sessionId, !sessionId.isEmpty {
            userInfo["sessionId"] = sessionId
        }
        if let requestId = payload.requestId, !requestId.isEmpty {
            userInfo["requestId"] = requestId
        }
        content.userInfo = userInfo

        let identifier = payload.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? UUID().uuidString
            : payload.id
        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        deliveryClient.add(request)
    }

    /// 为本地通知正文补充简洁明确的点击预期，帮助用户在切回前预判行动。
    public static func formattedBody(for payload: LocalNotificationPayload) -> String {
        let trimmed = payload.body.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.contains("切回") || trimmed.contains("原窗口") || trimmed.contains("点击") {
            return trimmed
        }

        let actionHint: String
        switch payload.eventKind {
        case "approval_pending":
            actionHint = "点击前往确认"
        case "stalled_or_red_alert":
            actionHint = "点击切回原窗口排查"
        case "long_wave_settled":
            actionHint = "点击切回原窗口查看"
        default:
            if payload.severity == "critical" || payload.severity == "warning" {
                actionHint = "点击切回原窗口排查"
            } else {
                actionHint = "点击切回原窗口"
            }
        }

        guard !trimmed.isEmpty else {
            return actionHint
        }
        if trimmed.hasSuffix("。") || trimmed.hasSuffix("！") || trimmed.hasSuffix("？") {
            return "\(trimmed)\(actionHint)"
        }
        return "\(trimmed) · \(actionHint)"
    }

    /// 供 `UNUserNotificationCenterDelegate` 与单元测试统一触发通知点击直达。
    public func handleActivatedNotification(userInfo: [AnyHashable: Any]) {
        let workspaceId = (userInfo["workspaceId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let cwd = (userInfo["cwd"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionId = (userInfo["sessionId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let requestId = (userInfo["requestId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        onNotificationActivated?(
            (workspaceId?.isEmpty == false) ? workspaceId : nil,
            (cwd?.isEmpty == false) ? cwd : nil,
            (sessionId?.isEmpty == false) ? sessionId : nil,
            (requestId?.isEmpty == false) ? requestId : nil
        )
    }

    // MARK: - UNUserNotificationCenterDelegate

    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let workspaceId = userInfo["workspaceId"] as? String
        let cwd = userInfo["cwd"] as? String
        let sessionId = userInfo["sessionId"] as? String
        let requestId = userInfo["requestId"] as? String

        var extracted: [AnyHashable: Any] = [:]
        if let workspaceId { extracted["workspaceId"] = workspaceId }
        if let cwd { extracted["cwd"] = cwd }
        if let sessionId { extracted["sessionId"] = sessionId }
        if let requestId { extracted["requestId"] = requestId }

        if Thread.isMainThread {
            MainActor.assumeIsolated {
                self.handleActivatedNotification(userInfo: extracted)
            }
            completionHandler()
        } else {
            Task { @MainActor [weak self] in
                self?.handleActivatedNotification(userInfo: extracted)
                completionHandler()
            }
        }
    }

    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list])
    }
}
