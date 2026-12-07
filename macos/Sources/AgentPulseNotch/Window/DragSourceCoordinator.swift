import AppKit
import CoreGraphics

/// 拖拽源持久代理：`beginDraggingSession` 要求 source 在整个拖拽会话期间不能释放，因此保持单例。
@MainActor
final class DragSourceCoordinator: NSObject {
    static let shared = DragSourceCoordinator()

    /// 拖拽进行中标记（浮窗 tick 据此冻结一切重定位与隐藏）
    var isDragging = false
    /// 拖放成功结束回调（operation != [] 时触发）
    var onDragEnd: (() -> Void)?

    func handleDragWillBegin() {
        isDragging = true
        AppTraceRecorder.shared.record("permission_drag_begin")
    }

    func handleDragDidEnd(operation: NSDragOperation) {
        isDragging = false
        AppTraceRecorder.shared.record(
            "permission_drag_end",
            data: ["op": "\(operation.rawValue)"]
        )
        if operation != [] {
            onDragEnd?()
        }
    }
}

extension DragSourceCoordinator: NSDraggingSource {
    nonisolated func draggingSession(
        _ session: NSDraggingSession,
        sourceOperationMaskFor context: NSDraggingContext
    ) -> NSDragOperation {
        MainActor.assumeIsolated { .copy }
    }

    nonisolated func draggingSession(
        _ session: NSDraggingSession,
        willBeginAt screenPoint: NSPoint
    ) {
        MainActor.assumeIsolated {
            handleDragWillBegin()
        }
    }

    nonisolated func draggingSession(
        _ session: NSDraggingSession,
        endedAt screenPoint: NSPoint,
        operation: NSDragOperation
    ) {
        MainActor.assumeIsolated {
            handleDragDidEnd(operation: operation)
        }
    }
}

/// 可拖拽的 Vigil 图标视图（位移 >= 5pt 起拖，使用 AppKit 原生 `NSURL` 负载等价于 Finder `public.file-url`）。
@MainActor
final class DraggableVigilIconView: NSImageView {
    private var pressOrigin: CGPoint?
    private var dragStarted = false

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        image = Self.resolveVigilIcon()
        imageScaling = .scaleProportionallyUpOrDown
        toolTip = "按住并拖动到「辅助功能」列表中"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .openHand)
    }

    override func mouseDown(with event: NSEvent) {
        pressOrigin = convert(event.locationInWindow, from: nil)
        dragStarted = false
        super.mouseDown(with: event)
    }

    override func mouseDragged(with event: NSEvent) {
        guard let origin = pressOrigin, !dragStarted else { return }
        let current = convert(event.locationInWindow, from: nil)
        let delta = hypot(current.x - origin.x, current.y - origin.y)
        if delta >= 5 {
            dragStarted = true
            beginDrag(with: event)
        }
    }

    override func mouseUp(with event: NSEvent) {
        pressOrigin = nil
        dragStarted = false
        super.mouseUp(with: event)
    }

    private func beginDrag(with event: NSEvent) {
        let appURL = Bundle.main.bundleURL as NSURL
        let item = NSDraggingItem(pasteboardWriter: appURL)
        let iconSize = frame.size
        let dragImage = Self.resolveVigilIcon()
        item.setDraggingFrame(
            NSRect(
                origin: CGPoint(x: -iconSize.width / 2, y: -iconSize.height / 2),
                size: iconSize
            ),
            contents: dragImage
        )
        beginDraggingSession(with: [item], event: event, source: DragSourceCoordinator.shared)
    }

    private static func resolveVigilIcon() -> NSImage? {
        if let appIcon = NSApp?.applicationIconImage, appIcon.isValid, appIcon.size != .zero {
            return appIcon
        }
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
}

/// 纯 AppKit 暗色 HUD 浮窗内容：左侧 48×48 可拖拽 Vigil 图标 + 右侧状态引导文案 + 右上角关闭按钮。
@MainActor
final class PermissionDragPanelContentView: NSView {
    private unowned let overlay: PermissionDragOverlay
    private var titleLabel: NSTextField!
    private var subtitleLabel: NSTextField!

    init(frame frameRect: NSRect, overlay: PermissionDragOverlay) {
        self.overlay = overlay
        super.init(frame: frameRect)
        buildSubviews()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func buildSubviews() {
        let effect = NSVisualEffectView(frame: bounds)
        effect.appearance = NSAppearance(named: .darkAqua)
        effect.material = .hudWindow
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 12
        effect.layer?.masksToBounds = true
        effect.layer?.borderWidth = 0.5
        effect.layer?.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor
        addSubview(effect)

        let iconSize: CGFloat = 48
        let iconY = bounds.midY - iconSize / 2
        let iconView = DraggableVigilIconView(
            frame: NSRect(x: 16, y: iconY, width: iconSize, height: iconSize)
        )
        addSubview(iconView)

        let textX: CGFloat = 76
        let titleWidth = bounds.width - textX - 28
        let title = NSTextField(labelWithString: "拖我到「辅助功能」列表")
        title.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        title.textColor = .labelColor
        title.lineBreakMode = .byTruncatingTail
        title.maximumNumberOfLines = 1
        title.frame = NSRect(x: textX, y: bounds.midY + 4, width: titleWidth, height: 18)
        addSubview(title)
        self.titleLabel = title

        let subtitleWidth = bounds.width - textX - 14
        let subtitle = NSTextField(wrappingLabelWithString: "松手即自动添加并开启 Vigil")
        subtitle.font = NSFont.systemFont(ofSize: 11, weight: .regular)
        subtitle.textColor = .secondaryLabelColor
        subtitle.maximumNumberOfLines = 2
        subtitle.frame = NSRect(x: textX, y: bounds.midY - 30, width: subtitleWidth, height: 30)
        addSubview(subtitle)
        self.subtitleLabel = subtitle

        let closeButton = NSButton(frame: NSRect(x: bounds.width - 24, y: bounds.height - 24, width: 16, height: 16))
        closeButton.isBordered = false
        closeButton.bezelStyle = .regularSquare
        closeButton.target = self
        closeButton.action = #selector(closeTapped)
        closeButton.toolTip = "关闭提示浮窗"
        if let xmark = NSImage(systemSymbolName: "xmark", accessibilityDescription: "关闭")?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold)) {
            closeButton.image = xmark
            closeButton.imagePosition = .imageOnly
            closeButton.contentTintColor = .secondaryLabelColor
        } else {
            closeButton.title = "×"
            closeButton.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        }
        addSubview(closeButton)
    }

    @objc private func closeTapped() {
        overlay.dismissByUser()
    }

    func updateForInitialPrompt() {
        titleLabel.stringValue = "拖我到「辅助功能」列表"
        subtitleLabel.stringValue = "松手即自动添加并开启 Vigil"
        subtitleLabel.textColor = .secondaryLabelColor
    }

    func updateForDropped() {
        titleLabel.stringValue = "已拖入列表 · 等待生效"
        subtitleLabel.stringValue = "输入密码或打开开关即生效"
        subtitleLabel.textColor = .systemGreen
    }

    func updateForRetryPrompt() {
        titleLabel.stringValue = "尚未检测到授权"
        subtitleLabel.stringValue = "可再次拖入列表，或先删除旧条目后重拖"
        subtitleLabel.textColor = .systemOrange
    }

    func updateForGranted() {
        titleLabel.stringValue = "辅助功能权限已开启"
        subtitleLabel.stringValue = "Vigil 已就绪，即将自动关闭"
        subtitleLabel.textColor = .systemGreen
    }
}
