import AppKit

/// App 入口：无 Dock 图标（accessory）的常驻伴生进程。
///
/// 用 `NSApplication` 直启而非 SwiftUI `App` 场景，纯粹是为了拿到
/// `.nonactivatingPanel` + 刘海贴顶所需的窗口级控制权。
@main
struct AgentPulseApp {

    /// `NSApplication.delegate` 是 unowned 引用，必须由静态存储强持有。
    @MainActor
    private static let delegate = AppDelegate()

    @MainActor
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.delegate = delegate
        app.run()
    }
}
