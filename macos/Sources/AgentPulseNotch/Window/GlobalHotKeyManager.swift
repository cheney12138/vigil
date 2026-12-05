import AppKit
import Carbon.HIToolbox
import Foundation
import os.log

// ============================================================================
// GlobalHotKeyManager — 免辅助功能权限的 Carbon 全局热键引擎与二段式防误批分发
// ----------------------------------------------------------------------------
// 1. 使用 Carbon `RegisterEventHotKey` 注册全局热键，无需「辅助功能」授权即可在
//    任意宿主应用前台时响应。
// 2. 提供纯函数 `CardShortcutDispatcher.decide(...)` 实现二段式防误批：
//    收起态按下审批/拒绝快捷键时，只展开并聚焦卡片（`.expandAndFocus`），
//    只有展开态且当前存在待处理卡片时才执行 `.executeApprove` / `.executeDeny`。
// ============================================================================

/// Vigil 支持的全局快捷键动作。
public enum VigilHotKeyAction: String, CaseIterable, Identifiable, Codable, Sendable {
    case togglePanel
    case approve
    case deny
    case jumpToHost

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .togglePanel: return "展开 / 收起灵动岛"
        case .approve: return "允许当前审批"
        case .deny: return "拒绝当前审批"
        case .jumpToHost: return "跳转到宿主窗口"
        }
    }
}

/// 快捷键组合（Carbon keyCode + 修饰键掩码 + 可读标签）。
public struct VigilHotKeyCombo: Equatable, Codable, Sendable {
    public let keyCode: UInt32
    public let carbonModifiers: UInt32
    public let displayLabel: String

    public init(keyCode: UInt32, carbonModifiers: UInt32, displayLabel: String? = nil) {
        self.keyCode = keyCode
        self.carbonModifiers = carbonModifiers
        if let displayLabel, !displayLabel.isEmpty {
            self.displayLabel = displayLabel
        } else {
            self.displayLabel = Self.formatDisplayLabel(
                keyCode: keyCode,
                carbonModifiers: carbonModifiers
            )
        }
    }

    public init(keyCode: UInt32, modifiers: NSEvent.ModifierFlags, displayLabel: String? = nil) {
        let carbon = Self.carbonModifiers(from: modifiers)
        self.init(keyCode: keyCode, carbonModifiers: carbon, displayLabel: displayLabel)
    }

    /// 将 AppKit 修饰键转换为 Carbon 修饰键掩码。
    public static func carbonModifiers(from flags: NSEvent.ModifierFlags) -> UInt32 {
        var mods: UInt32 = 0
        if flags.contains(.command) { mods |= UInt32(cmdKey) }
        if flags.contains(.shift)   { mods |= UInt32(shiftKey) }
        if flags.contains(.option)  { mods |= UInt32(optionKey) }
        if flags.contains(.control) { mods |= UInt32(controlKey) }
        return mods
    }

    /// 将 Carbon 修饰键掩码还原为 AppKit 修饰键。
    public var modifierFlags: NSEvent.ModifierFlags {
        var flags: NSEvent.ModifierFlags = []
        if (carbonModifiers & UInt32(cmdKey)) != 0     { flags.insert(.command) }
        if (carbonModifiers & UInt32(shiftKey)) != 0   { flags.insert(.shift) }
        if (carbonModifiers & UInt32(optionKey)) != 0  { flags.insert(.option) }
        if (carbonModifiers & UInt32(controlKey)) != 0 { flags.insert(.control) }
        return flags
    }

    /// 按固定修饰键顺序生成展示文案（如 `⌘⇧V`）。
    public static func formatDisplayLabel(keyCode: UInt32, carbonModifiers: UInt32) -> String {
        var parts: [String] = []
        if (carbonModifiers & UInt32(controlKey)) != 0 { parts.append("⌃") }
        if (carbonModifiers & UInt32(optionKey)) != 0  { parts.append("⌥") }
        if (carbonModifiers & UInt32(cmdKey)) != 0     { parts.append("⌘") }
        if (carbonModifiers & UInt32(shiftKey)) != 0   { parts.append("⇧") }
        parts.append(keyCodeDisplayString(keyCode))
        return parts.joined()
    }

    /// 将 Carbon virtual keyCode 映射为可读键帽名称。
    public static func keyCodeDisplayString(_ keyCode: UInt32) -> String {
        let table: [UInt32: String] = [
            UInt32(kVK_ANSI_A): "A", UInt32(kVK_ANSI_B): "B", UInt32(kVK_ANSI_C): "C",
            UInt32(kVK_ANSI_D): "D", UInt32(kVK_ANSI_E): "E", UInt32(kVK_ANSI_F): "F",
            UInt32(kVK_ANSI_G): "G", UInt32(kVK_ANSI_H): "H", UInt32(kVK_ANSI_I): "I",
            UInt32(kVK_ANSI_J): "J", UInt32(kVK_ANSI_K): "K", UInt32(kVK_ANSI_L): "L",
            UInt32(kVK_ANSI_M): "M", UInt32(kVK_ANSI_N): "N", UInt32(kVK_ANSI_O): "O",
            UInt32(kVK_ANSI_P): "P", UInt32(kVK_ANSI_Q): "Q", UInt32(kVK_ANSI_R): "R",
            UInt32(kVK_ANSI_S): "S", UInt32(kVK_ANSI_T): "T", UInt32(kVK_ANSI_U): "U",
            UInt32(kVK_ANSI_V): "V", UInt32(kVK_ANSI_W): "W", UInt32(kVK_ANSI_X): "X",
            UInt32(kVK_ANSI_Y): "Y", UInt32(kVK_ANSI_Z): "Z",
            UInt32(kVK_ANSI_0): "0", UInt32(kVK_ANSI_1): "1", UInt32(kVK_ANSI_2): "2",
            UInt32(kVK_ANSI_3): "3", UInt32(kVK_ANSI_4): "4", UInt32(kVK_ANSI_5): "5",
            UInt32(kVK_ANSI_6): "6", UInt32(kVK_ANSI_7): "7", UInt32(kVK_ANSI_8): "8",
            UInt32(kVK_ANSI_9): "9",
            UInt32(kVK_ANSI_Equal): "=", UInt32(kVK_ANSI_Minus): "-",
            UInt32(kVK_ANSI_LeftBracket): "[", UInt32(kVK_ANSI_RightBracket): "]",
            UInt32(kVK_ANSI_Quote): "'", UInt32(kVK_ANSI_Semicolon): ";",
            UInt32(kVK_ANSI_Backslash): "\\", UInt32(kVK_ANSI_Comma): ",",
            UInt32(kVK_ANSI_Slash): "/", UInt32(kVK_ANSI_Period): ".",
            UInt32(kVK_ANSI_Grave): "`",
            UInt32(kVK_Space): "Space",
            UInt32(kVK_Return): "↩",
            UInt32(kVK_Tab): "⇥",
            UInt32(kVK_Escape): "⎋",
            UInt32(kVK_Delete): "⌫",
            UInt32(kVK_ForwardDelete): "⌦",
            UInt32(kVK_LeftArrow): "←",
            UInt32(kVK_RightArrow): "→",
            UInt32(kVK_UpArrow): "↑",
            UInt32(kVK_DownArrow): "↓",
            UInt32(kVK_F1): "F1", UInt32(kVK_F2): "F2", UInt32(kVK_F3): "F3",
            UInt32(kVK_F4): "F4", UInt32(kVK_F5): "F5", UInt32(kVK_F6): "F6",
            UInt32(kVK_F7): "F7", UInt32(kVK_F8): "F8", UInt32(kVK_F9): "F9",
            UInt32(kVK_F10): "F10", UInt32(kVK_F11): "F11", UInt32(kVK_F12): "F12",
        ]
        return table[keyCode] ?? "Key(\(keyCode))"
    }
}

/// 快捷键独立 `UserDefaults` Key 命名空间（便于后续接入 `SettingsView` 与 `PulseStore`）。
public enum VigilHotKeyPreferenceKeys {
    public static let enabled = "vigil.hotkeys.enabled"
    public static let bindings = "vigil.hotkeys.bindings"
}

/// 默认全局快捷键表。
public enum VigilHotKeyDefaults {
    public static let cmdShiftModifiers: UInt32 = UInt32(cmdKey | shiftKey)

    public static let bindings: [VigilHotKeyAction: VigilHotKeyCombo] = [
        .togglePanel: VigilHotKeyCombo(
            keyCode: UInt32(kVK_ANSI_V),
            carbonModifiers: cmdShiftModifiers,
            displayLabel: "⌘⇧V"
        ),
        .approve: VigilHotKeyCombo(
            keyCode: UInt32(kVK_ANSI_A),
            carbonModifiers: cmdShiftModifiers,
            displayLabel: "⌘⇧A"
        ),
        .deny: VigilHotKeyCombo(
            keyCode: UInt32(kVK_ANSI_D),
            carbonModifiers: cmdShiftModifiers,
            displayLabel: "⌘⇧D"
        ),
        .jumpToHost: VigilHotKeyCombo(
            keyCode: UInt32(kVK_ANSI_J),
            carbonModifiers: cmdShiftModifiers,
            displayLabel: "⌘⇧J"
        ),
    ]

    public static func defaultCombo(for action: VigilHotKeyAction) -> VigilHotKeyCombo {
        if let combo = bindings[action] {
            return combo
        }
        return VigilHotKeyCombo(
            keyCode: UInt32(kVK_ANSI_V),
            carbonModifiers: cmdShiftModifiers,
            displayLabel: "⌘⇧V"
        )
    }

    public static func isEnabled(in userDefaults: UserDefaults = .standard) -> Bool {
        userDefaults.object(forKey: VigilHotKeyPreferenceKeys.enabled) as? Bool ?? true
    }

    public static func resolvedBindings(
        from userDefaults: UserDefaults = .standard
    ) -> [VigilHotKeyAction: VigilHotKeyCombo] {
        var resolved = bindings
        guard let data = userDefaults.data(forKey: VigilHotKeyPreferenceKeys.bindings),
              let decoded = try? JSONDecoder().decode([String: VigilHotKeyCombo].self, from: data) else {
            return resolved
        }
        for action in VigilHotKeyAction.allCases {
            if let custom = decoded[action.rawValue] {
                resolved[action] = custom
            }
        }
        return resolved
    }

    public static func saveBindings(
        _ newBindings: [VigilHotKeyAction: VigilHotKeyCombo],
        to userDefaults: UserDefaults = .standard
    ) {
        let keyed = Dictionary(uniqueKeysWithValues: newBindings.map { ($0.key.rawValue, $0.value) })
        if let encoded = try? JSONEncoder().encode(keyed) {
            userDefaults.set(encoded, forKey: VigilHotKeyPreferenceKeys.bindings)
        }
    }

    public static func displayLabel(
        for action: VigilHotKeyAction,
        userDefaults: UserDefaults = .standard
    ) -> String {
        resolvedBindings(from: userDefaults)[action]?.displayLabel ?? defaultCombo(for: action).displayLabel
    }
}

/// 二段式快捷键动作决策结果。
public enum CardShortcutDecision: Equatable, Sendable {
    case togglePanel
    case expandAndFocus
    case executeApprove
    case executeDeny
    case jumpToHost
    case noop
}

/// 纯函数二段式动作判定器：防止收起态盲批，确保用户先看到卡片再裁决。
public enum CardShortcutDispatcher {
    public static func decide(
        action: VigilHotKeyAction,
        isExpanded: Bool,
        hasPendingInteraction: Bool
    ) -> CardShortcutDecision {
        switch action {
        case .togglePanel:
            return .togglePanel
        case .jumpToHost:
            return .jumpToHost
        case .approve:
            guard hasPendingInteraction else { return .noop }
            return isExpanded ? .executeApprove : .expandAndFocus
        case .deny:
            guard hasPendingInteraction else { return .noop }
            return isExpanded ? .executeDeny : .expandAndFocus
        }
    }
}

/// 非隔离 Carbon 句柄托管盒，保证 `@MainActor` 类在 `deinit` 中也能安全释放底层 Carbon 资源。
private final class CarbonHotKeyStorage: @unchecked Sendable {
    var eventHandler: EventHandlerRef?
    var hotKeyRefs: [UInt32: EventHotKeyRef] = [:]
    var idToAction: [UInt32: VigilHotKeyAction] = [:]
    var nextID: UInt32 = 1

    func unregisterAll() {
        for ref in hotKeyRefs.values {
            UnregisterEventHotKey(ref)
        }
        hotKeyRefs.removeAll()
        idToAction.removeAll()

        if let handler = eventHandler {
            RemoveEventHandler(handler)
            eventHandler = nil
        }
    }
}

/// 弱引用上下文桥接，避免 Carbon C 回调持有已释放管理器。
private final class HotKeyHandlerTarget: @unchecked Sendable {
    weak var manager: GlobalHotKeyManager?
}

/// Carbon 全局快捷键管理器（免辅助功能权限）。
@MainActor
public final class GlobalHotKeyManager {
    public static let shared = GlobalHotKeyManager(
        isEnabled: VigilHotKeyDefaults.isEnabled(),
        bindings: VigilHotKeyDefaults.resolvedBindings(),
        registerOnInit: false
    )

    private nonisolated static let log = Logger(
        subsystem: "com.agentpulse.notch",
        category: "GlobalHotKey"
    )

    /// 4 字符签名 `"VGIL"`。
    private static let signature: OSType = {
        let chars: [UInt8] = Array("VGIL".utf8)
        return (OSType(chars[0]) << 24)
            | (OSType(chars[1]) << 16)
            | (OSType(chars[2]) << 8)
            | OSType(chars[3])
    }()

    public var isEnabled: Bool {
        didSet {
            guard isEnabled != oldValue else { return }
            if isEnabled {
                registerCurrentBindings()
            } else {
                unregisterAll()
            }
        }
    }

    public private(set) var bindings: [VigilHotKeyAction: VigilHotKeyCombo]
    public private(set) var failedActions: Set<VigilHotKeyAction> = []
    public var onAction: ((VigilHotKeyAction) -> Void)?

    private let storage = CarbonHotKeyStorage()
    private let callbackTarget = HotKeyHandlerTarget()

    public init(
        isEnabled: Bool = true,
        bindings: [VigilHotKeyAction: VigilHotKeyCombo] = VigilHotKeyDefaults.bindings,
        registerOnInit: Bool = false
    ) {
        self.isEnabled = isEnabled
        self.bindings = bindings
        self.callbackTarget.manager = self
        if registerOnInit, isEnabled {
            registerCurrentBindings()
        }
    }

    /// 更新按键绑定并在启用状态下立即重注册。
    @discardableResult
    public func updateBindings(_ newBindings: [VigilHotKeyAction: VigilHotKeyCombo]) -> Set<VigilHotKeyAction> {
        bindings = newBindings
        if isEnabled {
            registerCurrentBindings()
        } else {
            unregisterAll()
        }
        return failedActions
    }

    /// 以当前绑定重新注册所有 Carbon 热键。
    @discardableResult
    public func registerCurrentBindings() -> Set<VigilHotKeyAction> {
        unregisterAll()
        guard isEnabled else {
            failedActions = []
            return []
        }

        installHandlerIfNeeded()

        var failures: Set<VigilHotKeyAction> = []
        for action in VigilHotKeyAction.allCases {
            guard let combo = bindings[action] else { continue }
            let id = storage.nextID
            storage.nextID &+= 1
            if storage.nextID == 0 { storage.nextID = 1 }

            let hotKeyID = EventHotKeyID(signature: Self.signature, id: id)
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(
                combo.keyCode,
                combo.carbonModifiers,
                hotKeyID,
                GetApplicationEventTarget(),
                0,
                &ref
            )
            if status == noErr, let ref {
                storage.hotKeyRefs[id] = ref
                storage.idToAction[id] = action
            } else {
                failures.insert(action)
                Self.log.warning(
                    "RegisterEventHotKey failed (status \(status)) for action \(action.rawValue, privacy: .public)"
                )
            }
        }
        failedActions = failures
        return failures
    }

    /// 注销全部已注册热键并移除 Carbon 事件处理器。
    public func unregisterAll() {
        storage.unregisterAll()
        failedActions.removeAll()
    }

    fileprivate func handleHotKeyID(_ id: UInt32) {
        guard isEnabled, let action = storage.idToAction[id] else { return }
        onAction?(action)
    }

    private func installHandlerIfNeeded() {
        guard storage.eventHandler == nil else { return }
        var spec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let userData = Unmanaged.passUnretained(callbackTarget).toOpaque()
        var handler: EventHandlerRef?
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            vigilHotKeyEventHandler,
            1,
            &spec,
            userData,
            &handler
        )
        if status == noErr {
            storage.eventHandler = handler
        } else {
            Self.log.warning("InstallEventHandler failed with status \(status)")
        }
    }

    deinit {
        callbackTarget.manager = nil
        storage.unregisterAll()
    }
}

/// Carbon C 回调跳板：从 `EventRef` 取出 `EventHotKeyID` 并切回主线程分发。
private func vigilHotKeyEventHandler(
    _ callRef: EventHandlerCallRef?,
    _ event: EventRef?,
    _ userData: UnsafeMutableRawPointer?
) -> OSStatus {
    guard let event, let userData else { return OSStatus(eventNotHandledErr) }

    var hotKeyID = EventHotKeyID()
    let status = GetEventParameter(
        event,
        EventParamName(kEventParamDirectObject),
        EventParamType(typeEventHotKeyID),
        nil,
        MemoryLayout<EventHotKeyID>.size,
        nil,
        &hotKeyID
    )
    guard status == noErr else { return status }

    let target = Unmanaged<HotKeyHandlerTarget>.fromOpaque(userData).takeUnretainedValue()
    let id = hotKeyID.id
    DispatchQueue.main.async { [weak target] in
        guard let manager = target?.manager else { return }
        MainActor.assumeIsolated {
            manager.handleHotKeyID(id)
        }
    }
    return noErr
}
