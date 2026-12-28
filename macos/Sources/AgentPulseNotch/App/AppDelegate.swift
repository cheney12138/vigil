import AppKit
import Darwin
import ImageIO

extension Notification.Name {
    static let vigilOpenExperienceWorkshop = Notification.Name("vigil.openExperienceWorkshop")
}

/// 应用委托：组装 `PulseStore` + `NotchPanelController` + 菜单栏托盘。
///
/// 生命周期：`applicationDidFinishLaunching` 上屏面板并启动 socket 订阅；
/// `applicationWillTerminate` 停掉订阅并释放全局事件 monitor。
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {

    private let store: PulseStore
    private var activeFormFactor: WindowFormFactor
    private var activeOverlayController: DesktopOverlayController
    private var loadedSettingsWindowController: SettingsWindowController?
    private var settingsWindowController: SettingsWindowController {
        if let existing = loadedSettingsWindowController {
            return existing
        }
        let created = SettingsWindowController(store: store)
        created.onIdleTeardown = { [weak self, weak created] in
            guard let self, let created, self.loadedSettingsWindowController === created else { return }
            self.loadedSettingsWindowController = nil
        }
        loadedSettingsWindowController = created
        return created
    }

    private var statusItem: NSStatusItem?
    private var statusBarPopoverController: StatusBarPopoverController?
    private var openExperienceWorkshopObserver: NSObjectProtocol?
    private var deferredOpenExperienceWorkshopTask: Task<Void, Never>?
    private var sigtermSource: DispatchSourceSignal?
    private var isHandlingSigterm = false

    /// 从展开抽屉点击 `[● N]` 角标跳转设置时，先给收起弹簧让出 180ms，
    /// 避免冷启动 `SettingsWindowController.show(...)` 的同步布局阻塞主线程导致抽屉定格半秒再单帧消失。
    nonisolated static func experienceWorkshopOpenDelayNanoseconds(
        isDrawerCollapseInFlight: Bool,
        reduceMotion: Bool
    ) -> UInt64 {
        guard isDrawerCollapseInFlight && !reduceMotion else { return 0 }
        return 180_000_000
    }

    // MARK: Init

    override init() {
        let store = PulseStore()
        self.store = store
        self.activeFormFactor = store.windowFormFactor
        self.activeOverlayController = Self.makeOverlayController(for: store.windowFormFactor, store: store)
        super.init()
    }

    private static func makeOverlayController(
        for formFactor: WindowFormFactor,
        store: PulseStore
    ) -> DesktopOverlayController {
        switch formFactor {
        case .notch:
            return NotchPanelController(store: store)
        case .floatingWindow:
            return FloatingWindowPanelController(store: store)
        }
    }

    private func switchOverlayController(to formFactor: WindowFormFactor) {
        guard activeFormFactor != formFactor else {
            activeOverlayController.refreshWindowPreferences()
            return
        }
        activeOverlayController.hide()
        store.isExpanded = false
        store.visualExpanded = false
        store.isFloatingWindowShaded = false
        activeFormFactor = formFactor
        let nextController = Self.makeOverlayController(for: formFactor, store: store)
        activeOverlayController = nextController
        nextController.show()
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
        store.onWindowFormFactorChanged = { [weak self] formFactor in
            MainActor.assumeIsolated {
                self?.switchOverlayController(to: formFactor)
            }
        }
        store.onWindowPreferencesChanged = { [weak self] in
            MainActor.assumeIsolated {
                self?.activeOverlayController.refreshWindowPreferences()
            }
        }
        store.onResetFloatingWindowPositionRequested = { [weak self] in
            MainActor.assumeIsolated {
                self?.activeOverlayController.reposition()
            }
        }
        store.onDoNotDisturbChanged = { [weak self] enabled in
            MainActor.assumeIsolated {
                self?.updateStatusItemAppearance(isDoNotDisturb: enabled, animated: true)
            }
        }
        updateStatusItemAppearance(isDoNotDisturb: store.isDoNotDisturbEnabled, animated: false)
        store.onOpenSettingsRequested = { [weak self] request in
            Task { @MainActor [weak self] in
                self?.handleOpenSettingsRequest(request)
            }
        }
        VigilSoundManager.shared.startMonitoring()
        activeOverlayController.show()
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
            MainActor.assumeIsolated {
                guard let self else { return }
                let isCollapseInFlight = self.store.isAnimatingExpansion || self.store.visualExpanded
                let delayNs = Self.experienceWorkshopOpenDelayNanoseconds(
                    isDrawerCollapseInFlight: isCollapseInFlight,
                    reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
                )
                self.deferredOpenExperienceWorkshopTask?.cancel()
                self.deferredOpenExperienceWorkshopTask = Task { @MainActor [weak self] in
                    if delayNs > 0 {
                        try? await Task.sleep(nanoseconds: delayNs)
                    }
                    guard !Task.isCancelled, let self else { return }
                    self.deferredOpenExperienceWorkshopTask = nil
                    self.settingsWindowController.show(
                        tab: .savingsAndCleanup,
                        workshopSubtab: .rulesAndCleanup,
                        rulesCleanupFilter: .pendingReview,
                        expandRetrospective: true
                    )
                }
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        sigtermSource?.cancel()
        sigtermSource = nil
        deferredOpenExperienceWorkshopTask?.cancel()
        deferredOpenExperienceWorkshopTask = nil
        PermissionDragOverlay.shared.stopMonitoring()
        if let openExperienceWorkshopObserver {
            NotificationCenter.default.removeObserver(openExperienceWorkshopObserver)
            self.openExperienceWorkshopObserver = nil
        }
        AppTraceRecorder.shared.record("app_terminate")
        VigilSoundManager.shared.stopMonitoring()
        store.stop()
        statusBarPopoverController?.close()
        loadedSettingsWindowController?.closeSilently()
        activeOverlayController.hide()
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
            button.target = self
            button.action = #selector(statusBarButtonAction(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        statusItem = item
        updateStatusItemAppearance(isDoNotDisturb: store.isDoNotDisturbEnabled, animated: false)
        let popoverController = StatusBarPopoverController(
            store: store,
            actions: makeStatusBarPopoverActions()
        )
        popoverController.onVisibilityChanged = { [weak self] isVisible in
            self?.statusItem?.button?.highlight(isVisible)
        }
        statusBarPopoverController = popoverController
    }

    private func updateStatusItemAppearance(isDoNotDisturb: Bool, animated: Bool) {
        guard let button = statusItem?.button else { return }
        button.toolTip = isDoNotDisturb
            ? "Vigil · 免打扰中（仍保留高危审批）"
            : "Vigil · Agent 心电监护仪"
        let targetAlpha: CGFloat = isDoNotDisturb ? 0.45 : 1.0
        let shouldAnimate = animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if shouldAnimate {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.20
                ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                button.animator().alphaValue = targetAlpha
            }
        } else {
            button.alphaValue = targetAlpha
        }
    }

    private func handleOpenSettingsRequest(_ request: PendingSettingsOpenRequest) {
        statusBarPopoverController?.close()
        settingsWindowController.showWindow(
            tab: request.tab,
            workshopSubtab: request.workshopSubtab,
            rulesSubtab: request.rulesSubtab,
            rulesCleanupFilter: request.rulesCleanupFilter,
            expandRetrospective: request.expandRetrospective
        )
        if let dataSourcesSubtab = request.dataSourcesSubtab {
            settingsWindowController.navigation.selectDataSourcesSubtab(dataSourcesSubtab)
        }
        if let focusPlaybookId = request.focusPlaybookId, !focusPlaybookId.isEmpty {
            settingsWindowController.navigation.focusPlaybook(focusPlaybookId)
        }
        if let scrollTargetId = request.scrollTargetId, !scrollTargetId.isEmpty {
            settingsWindowController.navigation.requestScroll(to: scrollTargetId)
        }
        store.consumePendingSettingsOpenRequest(nonce: request.nonce)
    }

    private func makeStatusBarPopoverActions() -> StatusBarPopoverActions {
        StatusBarPopoverActions(
            onToggleNotch: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.store.toggleExpanded()
            },
            onToggleWindowFormFactor: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.store.setWindowFormFactor(
                    self.store.windowFormFactor == .notch ? .floatingWindow : .notch
                )
            },
            onToggleDoNotDisturb: { [weak self] in
                self?.store.toggleDoNotDisturb()
            },
            onOpenExperience: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.show(
                    tab: .savingsAndCleanup,
                    workshopSubtab: .rulesAndCleanup,
                    rulesCleanupFilter: self.store.totalPendingRuleReviewCount > 0 ? .pendingReview : nil,
                    expandRetrospective: self.store.unreadDistillCandidateCount > 0
                )
            },
            onOpenLegacyAudit: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.show(
                    tab: .savingsAndCleanup,
                    workshopSubtab: .localCleanup,
                    rulesCleanupFilter: .unused
                )
                self.settingsWindowController.navigation.requestScroll(to: "vigil-managed-artifacts-inventory")
            },
            onOpenImmuneReady: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.show(tab: .rulesAndAudit, rulesSubtab: .autoGuards)
                self.settingsWindowController.navigation.requestScroll(to: "vigil-immune-graduation-section")
            },
            onOpenUnusedRulesCleanup: { [weak self] filter in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.show(
                    tab: .savingsAndCleanup,
                    workshopSubtab: filter.targetWorkshopSubtab,
                    rulesCleanupFilter: filter
                )
            },
            onOpenWorkflowRecommendation: { [weak self] playbookId in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.show(tab: .savingsAndCleanup, workshopSubtab: .rulesAndCleanup)
                self.settingsWindowController.navigation.focusPlaybook(playbookId)
            },
            onOpenRulesAndAudit: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.showWindow(tab: .rulesAndAudit)
            },
            onOpenCostAudit: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.show(tab: .savingsAndCleanup, workshopSubtab: .costAndHygiene)
            },
            onOpenDataSources: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.showWindow(tab: .toolsAndRuntime)
            },
            onOpenPreferences: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.settingsWindowController.showWindow(tab: .islandScreen)
            },
            onCheckForUpdates: { [weak self] in
                self?.statusBarPopoverController?.close()
                VigilUpdater.shared.checkForUpdates()
            },
            onClearCompleted: { [weak self] in
                self?.store.clearCompletedWorkspaces()
            },
            onDaemonLifecycle: { [weak self] in
                guard let self else { return }
                if self.store.isConnected {
                    self.store.restartLocalDaemon()
                } else {
                    self.store.startLocalDaemon()
                }
            },
            onRefresh: { [weak self] in
                self?.store.refreshSnapshot()
            },
            onRepositionNotch: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.activeOverlayController.reposition()
            },
            onToggleAutoRetry: { [weak self] in
                self?.store.toggleAutoRetryEnabled()
            },
            onOpenLogsDirectory: { [weak self] in
                self?.statusBarPopoverController?.close()
                SettingsWindowController.openLogsDirectory()
            },
            onReplayOnboarding: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.store.replayOnboardingGuide()
            },
            onQuit: { [weak self] in
                guard let self else { return }
                self.statusBarPopoverController?.close()
                self.quitAction(nil)
            }
        )
    }

    @objc private func statusBarButtonAction(_ sender: Any?) {
        guard let button = statusItem?.button else { return }
        statusBarPopoverController?.toggle(relativeTo: button)
        if let isShown = statusBarPopoverController?.isShown {
            button.highlight(isShown)
        }
    }

    /// 加载应用图标（优先读取较小尺寸的 `Resources/app_icon_ui.png` 并按 256px 缩略解码，
    /// 避免在常驻内存中钉住 1024×1024 `AppIcon.icns` 的 4.1 MB CG image 后备缓冲）。
    private static func loadAppIcon() -> NSImage? {
        if let url = Bundle.main.url(forResource: "app_icon_ui", withExtension: "png") {
            if let downsampled = loadDownsampledImage(from: url, maxPixelSize: 256) {
                return downsampled
            }
            if let image = NSImage(contentsOf: url) {
                return image
            }
        }
        if let url = Bundle.main.url(forResource: "AppIcon", withExtension: "icns") {
            if let downsampled = loadDownsampledImage(from: url, maxPixelSize: 256) {
                return downsampled
            }
            if let image = NSImage(contentsOf: url) {
                return image
            }
        }
        return nil
    }

    private static func loadDownsampledImage(from url: URL, maxPixelSize: Int) -> NSImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return nil
        }
        return NSImage(cgImage: cgImage, size: NSSize(width: 128, height: 128))
    }

    /// 直接使用 CoreGraphics 绘制「切角监护窗 + 脉冲波 + 四芒星」矢量模板标，
    /// 避免运行时解析 `menubar_icon.svg` 拉起 CoreSVG 常驻内存，同时确保 `isTemplate` 完美适配浅/深色菜单栏。
    private static func makeStatusBarIcon() -> NSImage? {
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

    // MARK: Actions

    @objc private func openSettingsAction(_ sender: Any?) {
        statusBarPopoverController?.close()
        settingsWindowController.showWindow()
    }

    @objc private func checkForUpdatesAction(_ sender: Any?) {
        statusBarPopoverController?.close()
        VigilUpdater.shared.checkForUpdates()
    }

    @objc private func closeWindowAction(_ sender: Any?) {
        NSApp.sendAction(#selector(NSWindow.performClose(_:)), to: nil, from: nil)
    }

    @objc private func quitAction(_ sender: Any?) {
        statusBarPopoverController?.close()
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
