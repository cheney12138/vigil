import AppKit
import Carbon.HIToolbox
import SwiftUI

// ============================================================================
// StatusBarPopoverController — 无边框深色 NSPanel 菜单栏面板控制器
//
// 彻底替代系统原生白色 NSMenu / NSPopover，杜绝 macOS 26 灰白箭头与材质串色：
// - 固定 316pt 宽度，高度随 SwiftUI PreferenceKey 自适应并锚定顶边伸缩；
// - 精确定位在状态栏图标正下方 6pt，水平居中并钳制在 screen.visibleFrame 8pt 安全边距内；
// - 打开高亮状态栏图标，点击外部 / Esc / 屏幕参数变化 / 退出自动关闭并彻底释放全部监听。
// ============================================================================

private final class StatusBarPopoverPanel: NSPanel {
    var onEscapePressed: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        onEscapePressed?()
    }
}

private final class StatusBarPopoverHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private struct StatusBarPopoverHostContainer: View {
    let store: PulseStore
    let actions: StatusBarPopoverActions
    let onMeasuredHeightChange: (CGFloat) -> Void

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            StatusBarPopoverView(store: store, actions: actions)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(width: StatusBarPopoverLayout.width)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Color.clear)
        .onPreferenceChange(StatusBarPopoverHeightPreferenceKey.self) { height in
            guard height > 0 else { return }
            onMeasuredHeightChange(height)
        }
    }
}

@MainActor
final class StatusBarPopoverController: NSObject {

    private let store: PulseStore
    private let actions: StatusBarPopoverActions
    private var panel: StatusBarPopoverPanel?
    private var hostingView: StatusBarPopoverHostingView<StatusBarPopoverHostContainer>?

    private weak var anchorButton: NSStatusBarButton?
    private var lastAnchorButtonFrame: NSRect = .zero
    private var lastAnchorScreenFrame: NSRect?
    private var measuredContentHeight: CGFloat = 432

    private var globalClickMonitor: Any?
    private var localClickMonitor: Any?
    private var localKeyMonitor: Any?
    private var screenParametersObserver: NSObjectProtocol?
    private var appWillTerminateObserver: NSObjectProtocol?
    private var appDidResignActiveObserver: NSObjectProtocol?

    private(set) var isShown: Bool = false

    var panelFrame: NSRect {
        panel?.frame ?? .zero
    }

    private static var isRunningTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    init(store: PulseStore, actions: StatusBarPopoverActions) {
        self.store = store
        self.actions = actions
        super.init()
    }

    deinit {
        if let globalClickMonitor {
            NSEvent.removeMonitor(globalClickMonitor)
        }
        if let localClickMonitor {
            NSEvent.removeMonitor(localClickMonitor)
        }
        if let localKeyMonitor {
            NSEvent.removeMonitor(localKeyMonitor)
        }
        if let screenParametersObserver {
            NotificationCenter.default.removeObserver(screenParametersObserver)
        }
        if let appWillTerminateObserver {
            NotificationCenter.default.removeObserver(appWillTerminateObserver)
        }
        if let appDidResignActiveObserver {
            NotificationCenter.default.removeObserver(appDidResignActiveObserver)
        }
    }

    // MARK: - Public Lifecycle

    func toggle(relativeTo button: NSStatusBarButton) {
        if isShown {
            close()
        } else {
            show(relativeTo: button)
        }
    }

    func show(relativeTo button: NSStatusBarButton) {
        let targetPanel = ensurePanel()
        anchorButton = button

        if let buttonWindow = button.window {
            lastAnchorButtonFrame = buttonWindow.frame
            let targetScreen = buttonWindow.screen
                ?? NSScreen.screens.first(where: { $0.frame.intersects(buttonWindow.frame) })
                ?? NSScreen.main
                ?? NSScreen.screens.first
            lastAnchorScreenFrame = targetScreen?.visibleFrame
        } else if let fallbackScreen = NSScreen.main ?? NSScreen.screens.first {
            let visible = fallbackScreen.visibleFrame
            lastAnchorButtonFrame = NSRect(x: visible.maxX - 80, y: visible.maxY, width: 28, height: 24)
            lastAnchorScreenFrame = visible
        }

        hostingView?.rootView = makeRootContainer()
        if let hostingView {
            hostingView.layoutSubtreeIfNeeded()
            let fitHeight = hostingView.fittingSize.height
            if fitHeight >= 200 {
                measuredContentHeight = fitHeight
            }
        }
        let frame = currentTargetFrame(contentHeight: measuredContentHeight)
        targetPanel.setFrame(frame, display: true)
        targetPanel.invalidateShadow()

        isShown = true
        button.highlight(true)
        // AppKit 在左键松手后可能重置按钮高亮，下一轮主线程再同步一次确保打开态高亮稳定。
        DispatchQueue.main.async { [weak self, weak button] in
            guard let self, self.isShown else { return }
            button?.highlight(true)
        }

        installDismissMonitors()

        if !Self.isRunningTests {
            targetPanel.orderFrontRegardless()
        }
    }

    func close() {
        removeDismissMonitors()
        anchorButton?.highlight(false)
        anchorButton = nil
        isShown = false
        panel?.orderOut(nil)
    }

    // MARK: - Geometry

    static func computePopoverFrame(
        buttonFrameInScreen: NSRect,
        screenVisibleFrame: NSRect,
        contentHeight: CGFloat,
        width: CGFloat = StatusBarPopoverLayout.width
    ) -> CGRect {
        let topEdgeY = buttonFrameInScreen.minY - 6.0
        let bottomLimitY = screenVisibleFrame.minY + 8.0
        let availableHeight = max(200.0, topEdgeY - bottomLimitY)
        let clampedHeight = min(max(contentHeight, 200.0), availableHeight)

        let idealX = buttonFrameInScreen.midX - (width / 2.0)
        let minX = screenVisibleFrame.minX + 8.0
        let maxX = max(minX, screenVisibleFrame.maxX - width - 8.0)
        let clampedX = min(max(idealX, minX), maxX)

        let originY = topEdgeY - clampedHeight
        return CGRect(x: clampedX, y: originY, width: width, height: clampedHeight)
    }

    private func currentTargetFrame(contentHeight: CGFloat) -> NSRect {
        let liveButtonFrame = anchorButton?.window?.frame ?? lastAnchorButtonFrame
        let screenVisibleFrame: NSRect = {
            if let screen = anchorButton?.window?.screen {
                return screen.visibleFrame
            }
            if let matched = NSScreen.screens.first(where: { $0.frame.intersects(liveButtonFrame) }) {
                return matched.visibleFrame
            }
            if let lastAnchorScreenFrame {
                return lastAnchorScreenFrame
            }
            return NSScreen.main?.visibleFrame
                ?? NSScreen.screens.first?.visibleFrame
                ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        }()

        return Self.computePopoverFrame(
            buttonFrameInScreen: liveButtonFrame,
            screenVisibleFrame: screenVisibleFrame,
            contentHeight: contentHeight
        )
    }

    private func handleMeasuredHeightChange(_ newHeight: CGFloat) {
        guard newHeight > 0, abs(newHeight - measuredContentHeight) >= 0.5 else { return }
        measuredContentHeight = newHeight

        guard isShown, let panel else { return }
        let targetFrame = currentTargetFrame(contentHeight: newHeight)
        guard abs(panel.frame.height - targetFrame.height) >= 0.5
            || abs(panel.frame.origin.y - targetFrame.origin.y) >= 0.5 else {
            return
        }

        if Self.isRunningTests || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            panel.setFrame(targetFrame, display: true)
            panel.invalidateShadow()
        } else {
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = 0.18
                context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                panel.animator().setFrame(targetFrame, display: true)
            }, completionHandler: { [weak panel] in
                Task { @MainActor in
                    panel?.invalidateShadow()
                }
            })
        }
    }

    // MARK: - Panel Setup

    private func ensurePanel() -> StatusBarPopoverPanel {
        if let panel {
            return panel
        }

        let created = StatusBarPopoverPanel(
            contentRect: NSRect(x: 0, y: 0, width: StatusBarPopoverLayout.width, height: measuredContentHeight),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        created.isOpaque = false
        created.backgroundColor = .clear
        created.hasShadow = true
        created.level = .popUpMenu
        created.appearance = NSAppearance(named: .darkAqua)
        created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        created.animationBehavior = .none
        created.isReleasedWhenClosed = false
        created.isMovable = false
        created.onEscapePressed = { [weak self] in
            self?.close()
        }

        let host = StatusBarPopoverHostingView(rootView: makeRootContainer())
        if #available(macOS 13.0, *) {
            host.sizingOptions = []
        }
        host.wantsLayer = true
        host.layer?.backgroundColor = NSColor.clear.cgColor
        host.autoresizingMask = [.width, .height]
        host.frame = created.contentView?.bounds ?? NSRect(x: 0, y: 0, width: StatusBarPopoverLayout.width, height: measuredContentHeight)

        created.contentView = host
        self.hostingView = host
        self.panel = created
        return created
    }

    private func makeRootContainer() -> StatusBarPopoverHostContainer {
        StatusBarPopoverHostContainer(
            store: store,
            actions: actions,
            onMeasuredHeightChange: { [weak self] newHeight in
                self?.handleMeasuredHeightChange(newHeight)
            }
        )
    }

    // MARK: - Event Monitors & Lifecycle Observers

    private func installDismissMonitors() {
        if globalClickMonitor == nil {
            globalClickMonitor = NSEvent.addGlobalMonitorForEvents(
                matching: [.leftMouseDown, .rightMouseDown]
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.isShown else { return }
                    if let buttonFrame = self.anchorButton?.window?.frame,
                       buttonFrame.contains(NSEvent.mouseLocation) {
                        return
                    }
                    self.close()
                }
            }
        }

        if localClickMonitor == nil {
            localClickMonitor = NSEvent.addLocalMonitorForEvents(
                matching: [.leftMouseDown, .rightMouseDown]
            ) { [weak self] event in
                guard let self else { return event }
                MainActor.assumeIsolated {
                    guard self.isShown else { return }
                    if event.window === self.panel {
                        return
                    }
                    if let anchorButton = self.anchorButton,
                       let buttonWindow = anchorButton.window,
                       event.window === buttonWindow {
                        let pointInButton = anchorButton.convert(event.locationInWindow, from: nil)
                        if anchorButton.bounds.contains(pointInButton) {
                            return
                        }
                    }
                    self.close()
                }
                return event
            }
        }

        if localKeyMonitor == nil {
            localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
                guard let self else { return event }
                var consumed = false
                MainActor.assumeIsolated {
                    if self.isShown, event.keyCode == UInt16(kVK_Escape) {
                        self.close()
                        consumed = true
                    }
                }
                return consumed ? nil : event
            }
        }

        if screenParametersObserver == nil {
            screenParametersObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.close()
                }
            }
        }

        if appWillTerminateObserver == nil {
            appWillTerminateObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.willTerminateNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.close()
                }
            }
        }

        if appDidResignActiveObserver == nil {
            appDidResignActiveObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didResignActiveNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.close()
                }
            }
        }
    }

    private func removeDismissMonitors() {
        if let globalClickMonitor {
            NSEvent.removeMonitor(globalClickMonitor)
            self.globalClickMonitor = nil
        }
        if let localClickMonitor {
            NSEvent.removeMonitor(localClickMonitor)
            self.localClickMonitor = nil
        }
        if let localKeyMonitor {
            NSEvent.removeMonitor(localKeyMonitor)
            self.localKeyMonitor = nil
        }
        if let screenParametersObserver {
            NotificationCenter.default.removeObserver(screenParametersObserver)
            self.screenParametersObserver = nil
        }
        if let appWillTerminateObserver {
            NotificationCenter.default.removeObserver(appWillTerminateObserver)
            self.appWillTerminateObserver = nil
        }
        if let appDidResignActiveObserver {
            NotificationCenter.default.removeObserver(appDidResignActiveObserver)
            self.appDidResignActiveObserver = nil
        }
    }
}
