import AppKit

/// 应用委托：组装 `PulseStore` + `NotchPanelController` + 菜单栏托盘。
///
/// 生命周期：`applicationDidFinishLaunching` 上屏面板并启动 socket 订阅；
/// `applicationWillTerminate` 停掉订阅并释放全局事件 monitor。
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {

    private let store: PulseStore
    private let panelController: NotchPanelController

    private var statusItem: NSStatusItem?
    private var statusMenu: NSMenu?
    /// 菜单项引用，用于每次打开菜单时按实时状态刷新文案。
    private var statusHealthItem: NSMenuItem?
    private var toggleExpandedItem: NSMenuItem?
    private var togglePinnedItem: NSMenuItem?

    // MARK: Init

    override init() {
        let store = PulseStore()
        self.store = store
        self.panelController = NotchPanelController(store: store)
        super.init()
    }

    // MARK: NSApplicationDelegate

    func applicationDidFinishLaunching(_ notification: Notification) {
        AppTraceRecorder.shared.record("app_launch")
        setUpStatusItem()
        panelController.show()
        store.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        AppTraceRecorder.shared.record("app_terminate")
        store.stop()
        panelController.hide()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    // MARK: Status item

    private func setUpStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)

        if let button = item.button {
            if let image = NSImage(
                systemSymbolName: "waveform.path.ecg",
                accessibilityDescription: "AgentPulse"
            ) {
                image.isTemplate = true
                button.image = image
                button.imagePosition = .imageOnly
            } else {
                button.title = "🫀"
            }
            button.toolTip = "AgentPulse · Agent 心电监护仪"
        }

        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false

        let healthItem = NSMenuItem(title: "AgentPulse", action: nil, keyEquivalent: "")
        healthItem.isEnabled = false
        menu.addItem(healthItem)
        menu.addItem(.separator())

        let toggleItem = NSMenuItem(
            title: "展开灵动岛",
            action: #selector(toggleExpandedAction(_:)),
            keyEquivalent: ""
        )
        toggleItem.target = self
        menu.addItem(toggleItem)

        let pinItem = NSMenuItem(
            title: "钉住展开状态（调试常驻）",
            action: #selector(togglePinnedAction(_:)),
            keyEquivalent: "p"
        )
        pinItem.target = self
        menu.addItem(pinItem)

        let repositionItem = NSMenuItem(
            title: "重新定位到当前屏幕",
            action: #selector(repositionAction(_:)),
            keyEquivalent: ""
        )
        repositionItem.target = self
        menu.addItem(repositionItem)

        let refreshItem = NSMenuItem(
            title: "刷新快照",
            action: #selector(refreshAction(_:)),
            keyEquivalent: ""
        )
        refreshItem.target = self
        menu.addItem(refreshItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: "退出 AgentPulse",
            action: #selector(quitAction(_:)),
            keyEquivalent: "q"
        )
        quitItem.target = self
        menu.addItem(quitItem)

        item.menu = menu

        statusItem = item
        statusMenu = menu
        statusHealthItem = healthItem
        toggleExpandedItem = toggleItem
        togglePinnedItem = pinItem
    }

    /// 按实时状态刷新菜单文案（每次打开菜单时调用）。
    private func refreshMenuState() {
        let dots: NSString
        if !store.isConnected {
            dots = "⏳"
        } else {
            switch store.overallHealth {
            case .healthy: dots = "🟢"
            case .watch: dots = "🟡"
            case .alert: dots = "🔴"
            }
        }
        statusHealthItem?.title = "\(dots) \(store.overallHealth.label) · \(store.activeSessionCount) 个会话"
        toggleExpandedItem?.title = store.isExpanded ? "收起灵动岛" : "展开灵动岛"
        togglePinnedItem?.state = store.isPinned ? .on : .off
    }

    // MARK: Actions

    @objc private func toggleExpandedAction(_ sender: Any?) {
        store.toggleExpanded()
    }

    @objc private func togglePinnedAction(_ sender: Any?) {
        store.togglePinned()
    }

    @objc private func repositionAction(_ sender: Any?) {
        panelController.reposition()
    }

    @objc private func refreshAction(_ sender: Any?) {
        store.refreshSnapshot()
    }

    @objc private func quitAction(_ sender: Any?) {
        NSApp.terminate(nil)
    }
}

// MARK: - NSMenuDelegate

extension AppDelegate: NSMenuDelegate {
    /// AppKit 保证在主线程回调，`assumeIsolated` 安全。
    nonisolated func menuWillOpen(_ menu: NSMenu) {
        MainActor.assumeIsolated {
            self.refreshMenuState()
        }
    }
}
