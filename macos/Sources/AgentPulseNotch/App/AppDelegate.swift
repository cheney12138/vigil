import AppKit
import Darwin

extension Notification.Name {
    static let vigilOpenExperienceWorkshop = Notification.Name("vigil.openExperienceWorkshop")
    static let vigilOpenSettingsTour = Notification.Name("vigil.openSettingsTour")
}

/// 应用委托：组装 `PulseStore` + `NotchPanelController` + 菜单栏托盘。
///
/// 生命周期：`applicationDidFinishLaunching` 上屏面板并启动 socket 订阅；
/// `applicationWillTerminate` 停掉订阅并释放全局事件 monitor。
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {

    private let store: PulseStore
    private let panelController: NotchPanelController
    private var loadedSettingsWindowController: SettingsWindowController?
    private var settingsWindowController: SettingsWindowController {
        if let existing = loadedSettingsWindowController {
            return existing
        }
        let created = SettingsWindowController(store: store)
        loadedSettingsWindowController = created
        return created
    }

    private var statusItem: NSStatusItem?
    private var statusMenu: NSMenu?
    private var openExperienceWorkshopObserver: NSObjectProtocol?
    private var openSettingsTourObserver: NSObjectProtocol?
    private var sigtermSource: DispatchSourceSignal?
    private var isHandlingSigterm = false
    /// 菜单项引用，用于每次打开菜单时按实时状态刷新文案。
    private var statusHealthItem: NSMenuItem?
    private var clearCompletedItem: NSMenuItem?
    private var autoRetryItem: NSMenuItem?
    private var daemonActionItem: NSMenuItem?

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
        if let appIcon = Self.loadAppIcon() {
            NSApp.applicationIconImage = appIcon
        }
        setUpMainMenu()
        setUpStatusItem()
        VigilUpdater.shared.startIfNeeded()
        store.onWindowPreferencesChanged = { [weak self] in
            MainActor.assumeIsolated {
                self?.panelController.refreshWindowPreferences()
            }
        }
        VigilSoundManager.shared.startMonitoring()
        panelController.show()
        store.start()
        installSigtermHandler()

        PermissionDragOverlay.shared.startMonitoringSystemSettings { [weak self] in
            self?.store.showToast("Vigil 辅助功能权限已开启")
        }

        openExperienceWorkshopObserver = NotificationCenter.default.addObserver(
            forName: .vigilOpenExperienceWorkshop,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.settingsWindowController.show(
                    tab: .assets,
                    workshopSubtab: .experience
                )
            }
        }

        openSettingsTourObserver = NotificationCenter.default.addObserver(
            forName: .vigilOpenSettingsTour,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.settingsWindowController.startTour(resetCompletion: true)
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        sigtermSource?.cancel()
        sigtermSource = nil
        PermissionDragOverlay.shared.stopMonitoring()
        if let openExperienceWorkshopObserver {
            NotificationCenter.default.removeObserver(openExperienceWorkshopObserver)
            self.openExperienceWorkshopObserver = nil
        }
        if let openSettingsTourObserver {
            NotificationCenter.default.removeObserver(openSettingsTourObserver)
            self.openSettingsTourObserver = nil
        }
        AppTraceRecorder.shared.record("app_terminate")
        VigilSoundManager.shared.stopMonitoring()
        store.stop()
        loadedSettingsWindowController?.closeSilently()
        panelController.hide()
    }

    func applicationShouldSaveApplicationState(_ app: NSApplication) -> Bool {
        false
    }

    func applicationShouldRestoreApplicationState(_ app: NSApplication) -> Bool {
        false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func installSigtermHandler(
        onTerminate: @escaping @MainActor @Sendable () -> Void = { NSApp.terminate(nil) }
    ) {
        sigtermSource?.cancel()
        sigtermSource = nil
        isHandlingSigterm = false

        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        source.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                guard let self, !self.isHandlingSigterm else { return }
                self.isHandlingSigterm = true
                self.sigtermSource?.cancel()
                self.sigtermSource = nil
                onTerminate()
            }
        }
        sigtermSource = source
        source.resume()
    }

    func cancelSigtermHandlerForTesting() {
        sigtermSource?.cancel()
        sigtermSource = nil
        isHandlingSigterm = false
    }

    // MARK: Main Menu

    /// 为 `LSUIElement` 应用挂载精简原生主菜单，确保独立设置窗口内 `⌘C`/`⌘V`/`⌘A`/`⌘W`/`⌘,`/`⌘Q` 正常工作。
    private func setUpMainMenu() {
        let mainMenu = NSMenu()

        // 1) 应用菜单：Vigil
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Vigil")
        let settingsMenuItem = NSMenuItem(
            title: "设置…",
            action: #selector(openSettingsAction(_:)),
            keyEquivalent: ","
        )
        settingsMenuItem.target = self
        appMenu.addItem(settingsMenuItem)
        let checkForUpdatesMenuItem = NSMenuItem(
            title: "检查更新…",
            action: #selector(checkForUpdatesAction(_:)),
            keyEquivalent: ""
        )
        checkForUpdatesMenuItem.target = self
        appMenu.addItem(checkForUpdatesMenuItem)
        appMenu.addItem(.separator())
        let quitMenuItem = NSMenuItem(
            title: "退出 Vigil",
            action: #selector(quitAction(_:)),
            keyEquivalent: "q"
        )
        quitMenuItem.target = self
        appMenu.addItem(quitMenuItem)
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // 2) 文件 / 窗口菜单
        let fileMenuItem = NSMenuItem()
        let fileMenu = NSMenu(title: "文件")
        let closeMenuItem = NSMenuItem(
            title: "关闭窗口",
            action: #selector(closeWindowAction(_:)),
            keyEquivalent: "w"
        )
        closeMenuItem.target = self
        fileMenu.addItem(closeMenuItem)
        fileMenuItem.submenu = fileMenu
        mainMenu.addItem(fileMenuItem)

        // 3) 编辑菜单（经 Responder Chain 派发标准剪贴板与全选）
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(NSMenuItem(title: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(.separator())
        editMenu.addItem(NSMenuItem(title: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        NSApp.mainMenu = mainMenu
    }

    // MARK: Status item

    private func setUpStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)

        if let button = item.button {
            if let image = Self.makeStatusBarIcon() {
                button.image = image
                button.imagePosition = .imageOnly
            } else {
                button.title = "🫀"
            }
            button.toolTip = "Vigil · Agent 心电监护仪"
        }

        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false

        // 1) 顶部实时状态摘要（矢量状态点 + 与灵动岛完全一致的工作区口径，零 emoji）
        let healthItem = NSMenuItem(title: "Vigil 就绪", action: nil, keyEquivalent: "")
        healthItem.isEnabled = false
        healthItem.image = Self.makeStatusDotImage(color: NSColor.secondaryLabelColor)
        menu.addItem(healthItem)
        menu.addItem(.separator())

        // 2) 高频灵动岛操作
        let clearItem = NSMenuItem(
            title: "清空已结束任务",
            action: #selector(clearCompletedWorkspacesAction(_:)),
            keyEquivalent: ""
        )
        clearItem.target = self
        clearItem.image = Self.makeMenuSymbol("eraser")
        menu.addItem(clearItem)

        menu.addItem(.separator())

        // 3) 核心功能直达
        let costAuditItem = NSMenuItem(
            title: "Token 用量与费用…",
            action: #selector(openCostAuditAction(_:)),
            keyEquivalent: ""
        )
        costAuditItem.target = self
        costAuditItem.image = Self.makeMenuSymbol("flame")
        menu.addItem(costAuditItem)

        let sourcesItem = NSMenuItem(
            title: "AI 工具接入…",
            action: #selector(openDataSourcesAction(_:)),
            keyEquivalent: ""
        )
        sourcesItem.target = self
        sourcesItem.image = Self.makeMenuSymbol("cable.connector")
        menu.addItem(sourcesItem)

        let settingsItem = NSMenuItem(
            title: "偏好设置…",
            action: #selector(openPreferencesAction(_:)),
            keyEquivalent: ","
        )
        settingsItem.target = self
        settingsItem.image = Self.makeMenuSymbol("gearshape")
        menu.addItem(settingsItem)

        menu.addItem(.separator())

        let checkForUpdatesItem = NSMenuItem(
            title: "检查更新…",
            action: #selector(checkForUpdatesAction(_:)),
            keyEquivalent: ""
        )
        checkForUpdatesItem.target = self
        checkForUpdatesItem.image = Self.makeMenuSymbol("arrow.down.circle")
        menu.addItem(checkForUpdatesItem)

        menu.addItem(.separator())

        // 4) 低频维护与排障统一收进二级子菜单，保持一级菜单清爽克制
        let maintenanceItem = NSMenuItem(title: "维护与诊断", action: nil, keyEquivalent: "")
        maintenanceItem.image = Self.makeMenuSymbol("wrench.and.screwdriver")
        let maintenanceMenu = NSMenu(title: "维护与诊断")
        maintenanceMenu.autoenablesItems = false

        let daemonItem = NSMenuItem(
            title: "启动后台监听服务",
            action: #selector(daemonLifecycleAction(_:)),
            keyEquivalent: ""
        )
        daemonItem.target = self
        daemonItem.image = Self.makeMenuSymbol("play.circle")
        maintenanceMenu.addItem(daemonItem)
        maintenanceMenu.addItem(.separator())

        let refreshItem = NSMenuItem(
            title: "立即刷新状态",
            action: #selector(refreshAction(_:)),
            keyEquivalent: ""
        )
        refreshItem.target = self
        refreshItem.image = Self.makeMenuSymbol("arrow.clockwise")
        maintenanceMenu.addItem(refreshItem)

        let repositionItem = NSMenuItem(
            title: "重新定位到当前屏幕",
            action: #selector(repositionAction(_:)),
            keyEquivalent: ""
        )
        repositionItem.target = self
        repositionItem.image = Self.makeMenuSymbol("display")
        maintenanceMenu.addItem(repositionItem)

        let replayGuideItem = NSMenuItem(
            title: "灵动岛气泡引导（3 步）",
            action: #selector(replayOnboardingAction(_:)),
            keyEquivalent: ""
        )
        replayGuideItem.target = self
        replayGuideItem.image = Self.makeMenuSymbol("questionmark.bubble")
        maintenanceMenu.addItem(replayGuideItem)

        let settingsTourItem = NSMenuItem(
            title: "设置面板功能导览…",
            action: #selector(openSettingsTourAction(_:)),
            keyEquivalent: ""
        )
        settingsTourItem.target = self
        settingsTourItem.image = Self.makeMenuSymbol("map")
        maintenanceMenu.addItem(settingsTourItem)

        maintenanceMenu.addItem(.separator())

        let retryItem = NSMenuItem(
            title: "AI 断网报错时自动重试",
            action: #selector(toggleAutoRetryAction(_:)),
            keyEquivalent: ""
        )
        retryItem.target = self
        retryItem.image = Self.makeMenuSymbol("wifi.exclamationmark")
        maintenanceMenu.addItem(retryItem)

        let openLogsItem = NSMenuItem(
            title: "打开运行日志文件夹…",
            action: #selector(openLogsDirectoryAction(_:)),
            keyEquivalent: ""
        )
        openLogsItem.target = self
        openLogsItem.image = Self.makeMenuSymbol("folder")
        maintenanceMenu.addItem(openLogsItem)

        maintenanceItem.submenu = maintenanceMenu
        menu.addItem(maintenanceItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: "退出 Vigil",
            action: #selector(quitAction(_:)),
            keyEquivalent: "q"
        )
        quitItem.target = self
        quitItem.image = Self.makeMenuSymbol("power")
        menu.addItem(quitItem)

        item.menu = menu

        statusItem = item
        statusMenu = menu
        statusHealthItem = healthItem
        clearCompletedItem = clearItem
        autoRetryItem = retryItem
        daemonActionItem = daemonItem
    }

    /// 加载应用原生图标（优先读取 `Resources/AppIcon.icns`，兜底 `app_icon_ui.png`），供 Dock / 系统弹窗 / 关于面板展示。
    private static func loadAppIcon() -> NSImage? {
        if let url = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
           let image = NSImage(contentsOf: url) {
            return image
        }
        if let url = Bundle.main.url(forResource: "app_icon_ui", withExtension: "png"),
           let image = NSImage(contentsOf: url) {
            return image
        }
        return nil
    }

    /// 优先加载 `Resources/menubar_icon.svg`（定制「切角监护窗 + 脉冲波 + 四芒星」矢量模板标），
    /// 无 `.app` 资源包时用同坐标 CoreGraphics 矢量兜底，确保 `isTemplate` 完美适配浅/深色菜单栏。
    private static func makeStatusBarIcon() -> NSImage? {
        if let url = Bundle.main.url(forResource: "menubar_icon", withExtension: "svg"),
           let svgImage = NSImage(contentsOf: url) {
            svgImage.size = NSSize(width: 18, height: 18)
            svgImage.isTemplate = true
            return svgImage
        }

        let size = NSSize(width: 18, height: 18)
        let fallback = NSImage(size: size, flipped: true) { rect in
            let scale = min(rect.width, rect.height) / 20.0
            func pt(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
                NSPoint(x: rect.minX + x * scale, y: rect.minY + y * scale)
            }

            NSColor.black.setStroke()
            NSColor.black.setFill()

            // 1) 右上切角的圆角监护外框
            let framePath = NSBezierPath()
            framePath.move(to: pt(10.6, 3.3))
            framePath.line(to: pt(6.1, 3.3))
            framePath.curve(to: pt(2.2, 7.2), controlPoint1: pt(3.95, 3.3), controlPoint2: pt(2.2, 5.05))
            framePath.line(to: pt(2.2, 13.9))
            framePath.curve(to: pt(6.1, 17.8), controlPoint1: pt(2.2, 16.05), controlPoint2: pt(3.95, 17.8))
            framePath.line(to: pt(12.8, 17.8))
            framePath.curve(to: pt(16.7, 13.9), controlPoint1: pt(14.95, 17.8), controlPoint2: pt(16.7, 16.05))
            framePath.line(to: pt(16.7, 9.4))
            framePath.lineWidth = 1.65 * scale
            framePath.lineCapStyle = .round
            framePath.lineJoinStyle = .round
            framePath.stroke()

            // 2) 视窗中心脉冲波
            let wavePath = NSBezierPath()
            wavePath.move(to: pt(4.85, 11.05))
            wavePath.line(to: pt(6.55, 11.05))
            wavePath.line(to: pt(8.35, 6.75))
            wavePath.line(to: pt(10.6, 13.95))
            wavePath.line(to: pt(12.2, 11.05))
            wavePath.line(to: pt(13.95, 11.05))
            wavePath.lineWidth = 1.48 * scale
            wavePath.lineCapStyle = .round
            wavePath.lineJoinStyle = .round
            wavePath.stroke()

            // 3) 右上切口内的 AI 四芒星晶核
            let starPath = NSBezierPath()
            starPath.move(to: pt(15.45, 1.55))
            starPath.curve(to: pt(18.05, 4.15), controlPoint1: pt(15.76, 3.16), controlPoint2: pt(16.44, 3.84))
            starPath.curve(to: pt(15.45, 6.75), controlPoint1: pt(16.44, 4.46), controlPoint2: pt(15.76, 5.14))
            starPath.curve(to: pt(12.85, 4.15), controlPoint1: pt(15.14, 5.14), controlPoint2: pt(14.46, 4.46))
            starPath.curve(to: pt(15.45, 1.55), controlPoint1: pt(14.46, 3.84), controlPoint2: pt(15.14, 3.16))
            starPath.close()
            starPath.lineWidth = 0.52 * scale
            starPath.lineJoinStyle = .round
            starPath.fill()
            starPath.stroke()
            return true
        }
        fallback.isTemplate = true
        return fallback
    }

    private static func makeMenuSymbol(_ symbolName: String) -> NSImage? {
        let config = NSImage.SymbolConfiguration(pointSize: 13, weight: .regular)
        let image = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
            .withSymbolConfiguration(config)
        image?.isTemplate = true
        return image
    }

    private static func makeStatusDotImage(color: NSColor) -> NSImage {
        let size = NSSize(width: 14, height: 14)
        let image = NSImage(size: size, flipped: false) { _ in
            // 外圈淡色微光 + 内核 7.5pt 锐利实心点（彻底替代系统大圆球 emoji）
            color.withAlphaComponent(0.22).setFill()
            NSBezierPath(ovalIn: NSRect(x: 1.5, y: 1.5, width: 11, height: 11)).fill()

            color.setFill()
            NSBezierPath(ovalIn: NSRect(x: 3.25, y: 3.25, width: 7.5, height: 7.5)).fill()
            return true
        }
        image.isTemplate = false
        return image
    }

    /// 按实时状态刷新菜单文案（每次打开菜单时调用，与灵动岛 `workspaces` 口径 100% 同步）。
    private func refreshMenuState() {
        let (summaryText, dotColor) = buildStatusSummary()
        statusHealthItem?.title = summaryText
        statusHealthItem?.image = Self.makeStatusDotImage(color: dotColor)

        let completedCount = store.workspaces.filter { !$0.isBusy }.count
        clearCompletedItem?.isEnabled = completedCount > 0
        clearCompletedItem?.title = completedCount > 0
            ? "清空已结束任务（\(completedCount)）"
            : "暂无已结束任务"

        autoRetryItem?.state = store.autoRetryEnabled ? .on : .off

        if let daemonActionItem {
            daemonActionItem.title = store.isConnected ? "重启后台监听服务" : "启动后台监听服务"
            daemonActionItem.image = Self.makeMenuSymbol(
                store.isConnected ? "arrow.triangle.2.circlepath" : "play.circle"
            )
            daemonActionItem.isEnabled = !store.isDaemonActionInFlight
        }
    }

    private func buildStatusSummary() -> (title: String, color: NSColor) {
        guard store.isConnected else {
            return ("未连接后台服务", NSColor.systemGray)
        }
        let activePendingCount = store.pendingInteractions.filter { !$0.isExpired() }.count
        if activePendingCount > 0 {
            return (
                "待确认 · \(activePendingCount) 条交互请求",
                NSColor(srgbRed: 0.96, green: 0.65, blue: 0.14, alpha: 1.0)
            )
        }
        let busyWorkspaces = store.workspaces.filter { $0.isBusy || $0.waves.contains(where: \.isRunning) }
        let redWorkspaces = busyWorkspaces.filter(\.hasVisibleRedAlert)
        if !redWorkspaces.isEmpty {
            return (
                "需关注 · \(redWorkspaces.count) 个项目异常",
                NSColor(srgbRed: 0.96, green: 0.36, blue: 0.38, alpha: 1.0)
            )
        }
        if !busyWorkspaces.isEmpty {
            return (
                "运行中 · \(busyWorkspaces.count) 个项目",
                NSColor(srgbRed: 0.22, green: 0.78, blue: 0.48, alpha: 1.0)
            )
        }
        let readySources = store.agentSources.filter { $0.monitoringEnabled && ($0.detectedOnDisk || $0.activeSessionCount > 0) }.count
        if readySources > 0 {
            return ("就绪 · 监听 \(readySources) 个数据源", NSColor.secondaryLabelColor)
        }
        return ("Vigil 就绪 · 等待任务", NSColor.secondaryLabelColor)
    }

    // MARK: Actions

    @objc private func clearCompletedWorkspacesAction(_ sender: Any?) {
        store.clearCompletedWorkspaces()
    }

    @objc private func toggleAutoRetryAction(_ sender: Any?) {
        store.toggleAutoRetryEnabled()
    }

    @objc private func repositionAction(_ sender: Any?) {
        panelController.reposition()
    }

    @objc private func refreshAction(_ sender: Any?) {
        store.refreshSnapshot()
    }

    @objc private func daemonLifecycleAction(_ sender: Any?) {
        if store.isConnected {
            store.restartLocalDaemon()
        } else {
            store.startLocalDaemon()
        }
    }

    @objc private func replayOnboardingAction(_ sender: Any?) {
        store.replayOnboardingGuide()
    }

    @objc private func openSettingsTourAction(_ sender: Any?) {
        settingsWindowController.startTour(resetCompletion: true)
    }

    @objc private func openLogsDirectoryAction(_ sender: Any?) {
        SettingsWindowController.openLogsDirectory()
    }

    @objc private func openCostAuditAction(_ sender: Any?) {
        settingsWindowController.showWindow(tab: .costAudit)
    }

    @objc private func openDataSourcesAction(_ sender: Any?) {
        settingsWindowController.showWindow(tab: .dataSources)
    }

    @objc private func openPreferencesAction(_ sender: Any?) {
        settingsWindowController.showWindow(tab: .islandScreen)
    }

    @objc private func openSettingsAction(_ sender: Any?) {
        settingsWindowController.showWindow()
    }

    @objc private func checkForUpdatesAction(_ sender: Any?) {
        VigilUpdater.shared.checkForUpdates()
    }

    @objc private func closeWindowAction(_ sender: Any?) {
        NSApp.sendAction(#selector(NSWindow.performClose(_:)), to: nil, from: nil)
    }

    @objc private func quitAction(_ sender: Any?) {
        store.pruneExpiredInteractions()
        let activeCount = store.activeSessionCount
        let pendingCount = store.pendingInteractions.count
        guard activeCount > 0 || pendingCount > 0 else {
            NSApp.terminate(nil)
            return
        }

        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.window.appearance = NSAppearance(named: .darkAqua)
        if let appIcon = NSApp.applicationIconImage {
            alert.icon = appIcon
        }
        alert.messageText = "确认退出 Vigil？"
        switch (activeCount > 0, pendingCount > 0) {
        case (true, true):
            alert.informativeText = "当前仍有 \(activeCount) 个活跃运行中任务和 \(pendingCount) 条待审批请求。\n\n退出不会中断正在终端里运行的 AI 任务，仅停止实时审批拦截与完成提醒。"
        case (true, false):
            alert.informativeText = "当前仍有 \(activeCount) 个活跃运行中任务正在执行。\n\n退出不会中断正在终端里运行的 AI 任务，仅停止实时审批拦截与完成提醒。"
        case (false, true):
            alert.informativeText = "当前仍有 \(pendingCount) 条待审批请求尚未处理。\n\n退出不会中断正在终端里运行的 AI 任务，仅停止实时审批拦截与完成提醒。"
        case (false, false):
            alert.informativeText = "退出不会中断正在终端里运行的 AI 任务，仅停止实时审批拦截与完成提醒。"
        }

        let cancelButton = alert.addButton(withTitle: "取消")
        cancelButton.keyEquivalent = "\r"
        let confirmQuitButton = alert.addButton(withTitle: "仍然退出")
        confirmQuitButton.hasDestructiveAction = true

        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertSecondButtonReturn {
            NSApp.terminate(nil)
        }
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
