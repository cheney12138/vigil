import AppKit
import Foundation
import IOKit.ps
import Observation

extension VigilPreferenceKeys {
    public static let preventRunawayCommandEnabled = "vigil.guard.preventRunawayCommand"
    public static let preventInteractiveHangEnabled = "vigil.guard.preventInteractiveHang"
    public static let secretGuardEnabled = "vigil.guard.secretGuard"
    public static let coldCacheAlertEnabled = "vigil.guard.coldCacheAlert"
    public static let cacheKeepaliveEnabled = "vigil.guard.cacheKeepaliveEnabled"
    public static let cacheKeepaliveMaxPings = "vigil.guard.cacheKeepaliveMaxPings"
    public static let cacheKeepalivePauseOnBattery = "vigil.guard.cacheKeepalivePauseOnBattery"
    public static let pinnedWorkspaceIds = "vigil.pinnedWorkspaceIds"
}

/// 宿主机睡眠、锁屏、低电量与电池供电状态快照（供缓存保活守卫使用）。
public struct HostPresenceState: Equatable, Sendable {
    public var isSleeping: Bool
    public var isScreenLocked: Bool
    public var isLowPowerMode: Bool
    public var isOnBattery: Bool

    public init(
        isSleeping: Bool = false,
        isScreenLocked: Bool = false,
        isLowPowerMode: Bool = false,
        isOnBattery: Bool = false
    ) {
        self.isSleeping = isSleeping
        self.isScreenLocked = isScreenLocked
        self.isLowPowerMode = isLowPowerMode
        self.isOnBattery = isOnBattery
    }
}

/// 监听系统睡眠/唤醒、锁屏/解锁、低电量模式与电池供电变化，并以防抖方式上报给 `PulseStore`。
@MainActor
public final class HostPresenceMonitor {
    public var onChange: ((HostPresenceState, _ immediate: Bool) -> Void)?

    private let batteryStateProvider: () -> Bool
    private let lowPowerModeProvider: () -> Bool
    private let debounceNanoseconds: UInt64
    private var isStarted = false

    private(set) var currentState: HostPresenceState = HostPresenceState()
    nonisolated(unsafe) private var debounceTask: Task<Void, Never>?
    nonisolated(unsafe) private var workspaceObservers: [NSObjectProtocol] = []
    nonisolated(unsafe) private var distributedObservers: [NSObjectProtocol] = []
    nonisolated(unsafe) private var defaultObservers: [NSObjectProtocol] = []
    nonisolated(unsafe) private var powerSourceRunLoopSource: CFRunLoopSource?

    public init(
        debounceNanoseconds: UInt64 = 150_000_000,
        batteryStateProvider: @escaping () -> Bool = { HostPresenceMonitor.queryIsOnBattery() },
        lowPowerModeProvider: @escaping () -> Bool = { ProcessInfo.processInfo.isLowPowerModeEnabled }
    ) {
        self.debounceNanoseconds = debounceNanoseconds
        self.batteryStateProvider = batteryStateProvider
        self.lowPowerModeProvider = lowPowerModeProvider
    }

    deinit {
        debounceTask?.cancel()
        let wsCenter = NSWorkspace.shared.notificationCenter
        for observer in workspaceObservers {
            wsCenter.removeObserver(observer)
        }
        let distCenter = DistributedNotificationCenter.default()
        for observer in distributedObservers {
            distCenter.removeObserver(observer)
        }
        let nc = NotificationCenter.default
        for observer in defaultObservers {
            nc.removeObserver(observer)
        }
        if let source = powerSourceRunLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
        }
    }

    nonisolated public static func queryIsOnBattery() -> Bool {
        guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let sourceType = IOPSGetProvidingPowerSourceType(info)?.takeRetainedValue() as String? else {
            return false
        }
        return sourceType == kIOPSBatteryPowerValue
    }

    public func start() {
        guard !isStarted else { return }
        isStarted = true

        currentState.isLowPowerMode = lowPowerModeProvider()
        currentState.isOnBattery = batteryStateProvider()

        let wsCenter = NSWorkspace.shared.notificationCenter
        workspaceObservers.append(
            wsCenter.addObserver(
                forName: NSWorkspace.willSleepNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.update(isSleeping: true, immediate: true)
                }
            }
        )
        workspaceObservers.append(
            wsCenter.addObserver(
                forName: NSWorkspace.didWakeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.update(isSleeping: false, refreshPower: true, immediate: false)
                }
            }
        )

        let distCenter = DistributedNotificationCenter.default()
        distributedObservers.append(
            distCenter.addObserver(
                forName: NSNotification.Name("com.apple.screenIsLocked"),
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.update(isScreenLocked: true, immediate: false)
                }
            }
        )
        distributedObservers.append(
            distCenter.addObserver(
                forName: NSNotification.Name("com.apple.screenIsUnlocked"),
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.update(isScreenLocked: false, refreshPower: true, immediate: false)
                }
            }
        )

        let nc = NotificationCenter.default
        defaultObservers.append(
            nc.addObserver(
                forName: .NSProcessInfoPowerStateDidChange,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.refreshPowerState()
                }
            }
        )

        let context = Unmanaged.passUnretained(self).toOpaque()
        if let source = IOPSNotificationCreateRunLoopSource({ ctx in
            guard let ctx else { return }
            let monitor = Unmanaged<HostPresenceMonitor>.fromOpaque(ctx).takeUnretainedValue()
            Task { @MainActor [weak monitor] in
                monitor?.refreshPowerState()
            }
        }, context)?.takeRetainedValue() {
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            powerSourceRunLoopSource = source
        }

        onChange?(currentState, true)
    }

    public func stop() {
        debounceTask?.cancel()
        debounceTask = nil
        let wsCenter = NSWorkspace.shared.notificationCenter
        for observer in workspaceObservers {
            wsCenter.removeObserver(observer)
        }
        workspaceObservers.removeAll()

        let distCenter = DistributedNotificationCenter.default()
        for observer in distributedObservers {
            distCenter.removeObserver(observer)
        }
        distributedObservers.removeAll()

        let nc = NotificationCenter.default
        for observer in defaultObservers {
            nc.removeObserver(observer)
        }
        defaultObservers.removeAll()

        if let source = powerSourceRunLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
            powerSourceRunLoopSource = nil
        }
        isStarted = false
    }

    internal func update(
        isSleeping: Bool? = nil,
        isScreenLocked: Bool? = nil,
        isLowPowerMode: Bool? = nil,
        isOnBattery: Bool? = nil,
        refreshPower: Bool = false,
        immediate: Bool = false
    ) {
        var next = currentState
        if let isSleeping { next.isSleeping = isSleeping }
        if let isScreenLocked { next.isScreenLocked = isScreenLocked }
        if refreshPower {
            next.isLowPowerMode = lowPowerModeProvider()
            next.isOnBattery = batteryStateProvider()
        }
        if let isLowPowerMode { next.isLowPowerMode = isLowPowerMode }
        if let isOnBattery { next.isOnBattery = isOnBattery }
        currentState = next
        scheduleEmit(next, immediate: immediate)
    }

    internal func refreshPowerState() {
        update(
            isLowPowerMode: lowPowerModeProvider(),
            isOnBattery: batteryStateProvider(),
            immediate: false
        )
    }

    private func scheduleEmit(_ snapshot: HostPresenceState, immediate: Bool) {
        debounceTask?.cancel()
        if immediate || debounceNanoseconds == 0 {
            debounceTask = nil
            onChange?(snapshot, immediate)
            return
        }
        let delay = debounceNanoseconds
        debounceTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delay)
            guard !Task.isCancelled, let self else { return }
            self.onChange?(self.currentState, false)
        }
    }
}

// ============================================================================
// PulseStore — single source of truth for the notch UI.
// ----------------------------------------------------------------------------
// Consumes the daemon's NDJSON stream via `PulseSocketClient` and exposes a
// display-ready, main-actor-isolated state surface: sessions (sorted by recency),
// selection with automatic fallback, connection status, expanded/collapsed flag
// and transient toasts.
//
// Everything the SwiftUI layer needs is observable through `Observation`
// (`@Observable`), so views can read properties directly inside `body` without
// `@ObservedObject` plumbing.
// ============================================================================

public enum DrawerMode: String, Sendable, Equatable {
    case runtime
    case assets
}

public struct HarnessPlaybookBatchTarget: Sendable, Equatable {
    public let sourceId: String
    public let playbookId: String
    public let enabled: Bool

    public init(sourceId: String, playbookId: String, enabled: Bool = true) {
        self.sourceId = sourceId
        self.playbookId = playbookId
        self.enabled = enabled
    }
}

public struct PendingFlightPeerConflict: Identifiable, Equatable, Sendable {
    public let id: String
    public let repoRoot: String
    public let anchorId: String
    public let waveId: String?
    public let sessionId: String?
    public let peerConflictPaths: [String]
    public let safeRollbackPaths: [String]
    public let bashUntrackedPaths: [String]
    public let message: String

    public init(
        id: String = UUID().uuidString,
        repoRoot: String,
        anchorId: String,
        waveId: String? = nil,
        sessionId: String? = nil,
        peerConflictPaths: [String],
        safeRollbackPaths: [String],
        bashUntrackedPaths: [String] = [],
        message: String
    ) {
        self.id = id
        self.repoRoot = repoRoot
        self.anchorId = anchorId
        self.waveId = waveId
        self.sessionId = sessionId
        self.peerConflictPaths = peerConflictPaths
        self.safeRollbackPaths = safeRollbackPaths
        self.bashUntrackedPaths = bashUntrackedPaths
        self.message = message
    }
}

struct PendingSettingsOpenRequest: Equatable, Sendable {
    let tab: SettingsTab
    let dataSourcesSubtab: DataSourcesSubtab?
    let workshopSubtab: HarnessWorkshopSubtab?
    let rulesSubtab: ApprovalRulesSubtab?
    let rulesCleanupFilter: RulesCleanupTopFilter?
    let scrollTargetId: String?
    let focusPlaybookId: String?
    let expandRetrospective: Bool
    let nonce: Int

    init(
        tab: SettingsTab,
        dataSourcesSubtab: DataSourcesSubtab? = nil,
        workshopSubtab: HarnessWorkshopSubtab? = nil,
        rulesSubtab: ApprovalRulesSubtab? = nil,
        rulesCleanupFilter: RulesCleanupTopFilter? = nil,
        scrollTargetId: String? = nil,
        focusPlaybookId: String? = nil,
        expandRetrospective: Bool = false,
        nonce: Int
    ) {
        self.tab = tab
        self.dataSourcesSubtab = dataSourcesSubtab
        self.workshopSubtab = workshopSubtab
        self.rulesSubtab = rulesSubtab
        self.rulesCleanupFilter = rulesCleanupFilter
        self.scrollTargetId = scrollTargetId
        self.focusPlaybookId = focusPlaybookId
        self.expandRetrospective = expandRetrospective
        self.nonce = nonce
    }
}

public struct DistillObservabilityNotice: Equatable, Sendable {
    public let id: UUID
    public let ok: Bool
    public let message: String
    public let showJumpToExperience: Bool

    public init(id: UUID = UUID(), ok: Bool, message: String, showJumpToExperience: Bool = false) {
        self.id = id
        self.ok = ok
        self.message = message
        self.showJumpToExperience = showJumpToExperience
    }
}

public struct ProjectRetrospectiveNotice: Equatable, Identifiable, Sendable {
    public let id: UUID
    public let message: String
    public let isError: Bool
    public let showJumpToActiveRules: Bool

    public init(
        id: UUID = UUID(),
        message: String,
        isError: Bool = false,
        showJumpToActiveRules: Bool = false
    ) {
        self.id = id
        self.message = message
        self.isError = isError
        self.showJumpToActiveRules = showJumpToActiveRules
    }
}

@MainActor
@Observable
public final class PulseStore {

    // MARK: - 主动告警冒泡横幅

    /// 收起态从刘海下方「滴」出来的一条告警胶囊（卡住 / 报错循环 / 等待确认）。
    /// 只在用户没收起时捕捉一次，6 秒后自动收回；点击直达对应项目。
    public struct AlertBannerState: Equatable, Sendable {
        public let id: String
        public let workspaceId: String
        public let projectName: String
        public let message: String
        public let isCritical: Bool
        /// v0.9：这条冒泡是不是「交互请求」（权限确认 / 等待选择）。
        /// 交互冒泡常驻到用户处理或请求过期，不参与 6 秒自动收回。
        public let isInteraction: Bool
        /// 交互冒泡对应的请求 id（普通告警为 nil）。
        public let requestId: String?

        public init(
            id: String,
            workspaceId: String,
            projectName: String,
            message: String,
            isCritical: Bool,
            isInteraction: Bool = false,
            requestId: String? = nil
        ) {
            self.id = id
            self.workspaceId = workspaceId
            self.projectName = projectName
            self.message = message
            self.isCritical = isCritical
            self.isInteraction = isInteraction
            self.requestId = requestId
        }
    }

    /// 当前正在冒泡的告警（nil = 不冒泡）。
    public var transientAlertBanner: AlertBannerState?

    // MARK: - 并行任务完成轻量微展提示（Completion Peek）

    public enum CompletionPeekTone: String, Equatable, Sendable {
        case success
        case warn
        case failed
    }

    public enum CompletionPeekKind: Equatable, Sendable {
        case taskCompleted
        case actionReceipt
    }

    public struct CompletionPeekState: Equatable, Sendable {
        public let id: String
        public let workspaceId: String
        public let externalTaskId: String?
        public let agentType: String
        public let title: String
        public let subtitle: String
        public let completedCount: Int
        public let remainingBusyCount: Int
        public let tone: CompletionPeekTone
        public let followUpPrompt: String?
        public let hasCodeChanges: Bool
        public let cwd: String
        public let sessionId: String
        public let projectName: String
        public let terminal: TerminalRoutingHint?
        /// 无头外部任务（如 Multica / Linear / GitHub）的浏览器直达链接；非空时微展主跳转打开浏览器而非切本地窗口。
        public let externalUrl: String?
        /// 达到换窗水位线时附带的体检报告（驱动手办右侧强提示对话气泡与稳态驻留）。
        public let rolloverHygiene: SessionHygieneReport?
        public let rolloverTitle: String?
        public let rolloverMetrics: String?
        public let rolloverHandoffText: String?
        public let rolloverActionTitle: String?
        public let rolloverRecommendedAction: HygieneRecommendedAction?
        public let rolloverSeverity: HygieneDecisionSeverity?
        /// true 时附带轻量可关闭的换窗建议条，但绝不吞掉正常交付摘要。
        public let isPersistentRollover: Bool
        public let kind: CompletionPeekKind
        public let actionRequestId: String?
        public let receiptBadgeText: String?
        public let receiptSymbolName: String?
        public let customLingerSeconds: TimeInterval?
        public let autoCompactReceipt: AutoCompactReceipt?

        public init(
            id: String,
            workspaceId: String,
            externalTaskId: String?,
            agentType: String,
            title: String,
            subtitle: String,
            completedCount: Int,
            remainingBusyCount: Int,
            tone: CompletionPeekTone,
            followUpPrompt: String? = nil,
            hasCodeChanges: Bool = false,
            cwd: String = "",
            sessionId: String = "",
            projectName: String = "",
            terminal: TerminalRoutingHint? = nil,
            externalUrl: String? = nil,
            rolloverHygiene: SessionHygieneReport? = nil,
            rolloverTitle: String? = nil,
            rolloverMetrics: String? = nil,
            rolloverHandoffText: String? = nil,
            rolloverActionTitle: String? = nil,
            rolloverRecommendedAction: HygieneRecommendedAction? = nil,
            rolloverSeverity: HygieneDecisionSeverity? = nil,
            isPersistentRollover: Bool = false,
            kind: CompletionPeekKind = .taskCompleted,
            actionRequestId: String? = nil,
            receiptBadgeText: String? = nil,
            receiptSymbolName: String? = nil,
            customLingerSeconds: TimeInterval? = nil,
            autoCompactReceipt: AutoCompactReceipt? = nil
        ) {
            self.id = id
            self.workspaceId = workspaceId
            self.externalTaskId = externalTaskId
            self.agentType = agentType
            self.title = title
            self.subtitle = subtitle
            self.completedCount = completedCount
            self.remainingBusyCount = remainingBusyCount
            self.tone = tone
            self.followUpPrompt = followUpPrompt
            self.hasCodeChanges = hasCodeChanges
            self.cwd = cwd
            self.sessionId = sessionId
            self.projectName = projectName
            self.terminal = terminal
            self.externalUrl = externalUrl
            self.rolloverHygiene = rolloverHygiene
            self.rolloverTitle = rolloverTitle
            self.rolloverMetrics = rolloverMetrics
            self.rolloverHandoffText = rolloverHandoffText
            self.rolloverActionTitle = rolloverActionTitle
            self.rolloverRecommendedAction = rolloverRecommendedAction
            self.rolloverSeverity = rolloverSeverity
            self.isPersistentRollover = isPersistentRollover
            self.kind = kind
            self.actionRequestId = actionRequestId
            self.receiptBadgeText = receiptBadgeText
            self.receiptSymbolName = receiptSymbolName
            self.customLingerSeconds = customLingerSeconds
            self.autoCompactReceipt = autoCompactReceipt
        }

        public func withoutHygieneAttachment() -> CompletionPeekState {
            CompletionPeekState(
                id: id,
                workspaceId: workspaceId,
                externalTaskId: externalTaskId,
                agentType: agentType,
                title: title,
                subtitle: subtitle,
                completedCount: completedCount,
                remainingBusyCount: remainingBusyCount,
                tone: tone,
                followUpPrompt: followUpPrompt,
                hasCodeChanges: hasCodeChanges,
                cwd: cwd,
                sessionId: sessionId,
                projectName: projectName,
                terminal: terminal,
                externalUrl: externalUrl,
                rolloverHygiene: nil,
                rolloverTitle: nil,
                rolloverMetrics: nil,
                rolloverHandoffText: nil,
                rolloverActionTitle: nil,
                rolloverRecommendedAction: nil,
                rolloverSeverity: nil,
                isPersistentRollover: false,
                kind: kind,
                actionRequestId: actionRequestId,
                receiptBadgeText: receiptBadgeText,
                receiptSymbolName: receiptSymbolName,
                customLingerSeconds: customLingerSeconds,
                autoCompactReceipt: autoCompactReceipt
            )
        }
    }

    /// 并行任务完成微展悬停提示（nil = 不微展）。
    public var completionPeek: CompletionPeekState?
    /// 视觉微展态：由 `NotchPanelController` 在 NSPanel 静默扩窗后的下一帧驱动。
    public var visualPeek: Bool = false
    /// 点击或悬停展开某个外部子任务微展提示时，供 `ExpandedDrawerView` 自动切到对应子任务 pill。
    public var pendingExternalTaskFocusId: String?
    /// 完成微展提示的悬停停留时长（秒）。
    public static let completionPeekLingerSeconds: Double = 1.85

    // MARK: - Observable state

    /// All live sessions, most recently active first.
    public var sessions: [LiveSessionSnapshot] = []
    /// 项目级工作区（v0.5）：同一目录的多个会话折叠成一个干净 Tab。
    /// 旧版 daemon 不发该字段，此时保持空数组，UI 优雅回落原来的会话切换条。
    public var workspaces: [WorkspaceSummary] = []
    public var selectedWorkspaceId: String?
    public var selectedSessionId: String?
    public var isConnected: Bool = false
    public var isExpanded: Bool = false {
        didSet {
            if !isExpanded {
                expandedHeightShrinkHoldHeight = nil
            }
        }
    }
    /// 视觉展开态：由 `NotchPanelController` 在窗口尺寸切换到位后的下一帧驱动，
    /// 用于把「NSPanel 几何」与「SwiftUI 水滴形变」解耦成两阶段编排。
    /// `isExpanded` 是逻辑意图（谁该展开），`visualExpanded` 是绘制指令（此刻长多大）。
    public var visualExpanded: Bool = false
    /// 展开/收起弹簧动画期间的标记，供视图在动画帧期避免额外布局抖动。
    public var isAnimatingExpansion: Bool = false
    /// 免打扰视觉退隐态：由 `NotchPanelController` 在 `orderOut` 前 / `orderFrontRegardless` 后一帧驱动，
    /// 实现「入檐退隐」与「檐下轻落」两阶段合成层过渡，避免硬切闪现。
    public var visualDndRetracted: Bool = false
    /// 免打扰苏醒扫光计数器：仅在退出免打扰并真实回显折叠态时递增，驱动 `NotchRootView` 1px 地平线自检扫光。
    public var dndWakeSweepNonce: Int = 0
    /// 免打扰开关变更回调，供 `AppDelegate` 同步菜单栏图标降暗与提示文案。
    public var onDoNotDisturbChanged: ((Bool) -> Void)?
    // MARK: - 用户设置偏好（持久化至 UserDefaults）

    public var screenPlacementMode: ScreenPlacementMode
    public var windowFormFactor: WindowFormFactor
    public var floatingWindowAlwaysOnTop: Bool
    public var floatingBarExpandGesture: FloatingBarExpandGesture
    public var floatingWindowAutoShadeOnClickOutside: Bool
    public var floatingWindowMagneticSnapEnabled: Bool
    public var isFloatingWindowShaded: Bool = false
    public var hoverToExpandEnabled: Bool
    public var hoverExpandDelayPreset: HoverDelayPreset
    /// 开发调试常驻开关：开启后点击窗口外部不会自动收起。
    public var isPinned: Bool
    /// 菜单栏一键免打扰：开启后暂隐灵动岛、静默常规完成/告警微展与音效，但仍保留高危审批唤醒。
    public var isDoNotDisturbEnabled: Bool = false
    public var autoExpandOnApproval: Bool
    public var completionPeekEnabled: Bool
    public var completionPeekDurationPreset: PeekDurationPreset
    public var hygieneOverloadPeekEnabled: Bool
    public var alertBannerEnabled: Bool
    public var alertBannerDurationPreset: AlertDurationPreset
    /// 允许后台未挂载的 Antigravity 原生弹窗自动切窗代点（默认关闭，避免未点原窗口却闪切 Tab）。
    /// 当前处于展开编辑态的内联文本输入源 ID（如无窗单句纠偏/评论重跑），用于临时允许非激活灵动岛接键盘输入。
    public private(set) var activeInlineInputIds: Set<String> = []
    public var isInlineInputActive: Bool { !activeInlineInputIds.isEmpty }
    /// 当前处于展开阅读态的浮层 ID 集合（如 Diff/报告浮层、Popover），避免自动收起打断阅读。
    public private(set) var activeReadingOverlayIds: Set<String> = []
    public var hasActiveReadingOverlay: Bool { !activeReadingOverlayIds.isEmpty }
    /// 已点击「✓ 已阅」确认的已完成波次 ID 集合，避免重复高亮提醒。
    public private(set) var acknowledgedWaveIds: Set<String> = []
    public var allowBackgroundTabSwitchApproval: Bool
    public var restorePanelAfterBackgroundApproval: Bool
    /// 网络中断（EOF / 超时等可重试报错）自动静默重试开关（默认开启）。
    public var autoRetryEnabled: Bool
    public var autoRetryLimitPreset: AutoRetryLimitPreset
    /// 异常自动重试累计次数与最近明细（独立于偏好设置重置保留）。
    public private(set) var autoRetryAudit: AutoRetryAuditSnapshot
    public var foregroundDeferralMode: ForegroundDeferralMode
    public var completedTabRetentionPreset: CompletedTabRetentionPreset
    public var maxWorkspaceTabsPreset: MaxWorkspaceTabsPreset
    /// 用户手动固定的工作区 ID 集合（持久化至 UserDefaults，不被「清已结束」或自动收起清理）。
    public var pinnedWorkspaceIds: Set<String>
    /// 运行时轻量护栏提醒开关（撞文件 / 历史踩坑，默认关闭）。
    public var runtimeGuardrailHintsEnabled: Bool
    /// 高危终端命令二次确认开关（默认关闭）。
    public var dangerousCommandGuardEnabled: Bool
    /// 远端推送、非主干合入主干与发版部署确认开关（默认关闭）。
    public var gitPushAndReleaseGuardEnabled: Bool
    /// Phase 5 (P7): 无窗托管会话专属 Git commit/push 防乱推门禁开关（默认开启）。
    public var headlessGitGuardEnabled: Bool
    /// 信任项目白名单（自动跳过高危命令确认与全局自定义确认规则；仍强制执行直接拦截与仓库规则）。
    public var trustedProjects: [String]
    /// 「自动护栏 → 高危系统与破坏性 Git 确认」专属排除项目列表。
    public var dangerousCommandExcludeProjects: [String]
    /// 「自动护栏 → 远端推送、合入主干与发版确认」专属排除项目列表。
    public var gitPushAndReleaseExcludeProjects: [String]
    /// 开启时后台收到 Antigravity 提问可在灵动岛直接作答；关闭后交回 AGY 原生弹窗作答（默认开启）。
    public var agyIslandQuestionReplyEnabled: Bool
    /// 省时防浪费护栏：常驻与交互挂死拦截（默认开启）。
    public var preventInteractiveHangEnabled: Bool
    /// 省时防浪费护栏：拦截慢搜索与重复报错空转（默认开启）。
    public var preventRunawayCommandEnabled: Bool
    /// 安全底线护栏：硬编码密钥与凭据外发拦截（默认开启）。
    public var secretGuardEnabled: Bool
    /// 省时防浪费护栏：长对话变冷前灵动岛提前提醒（默认开启）。
    public var coldCacheAlertEnabled: Bool
    /// 长对话闲置自动保活缓存开关（默认开启，内置费率与硬件安全护栏）。
    public var cacheKeepaliveEnabled: Bool
    /// 单次空闲周期内自动保活上限（默认 3 次，限制在 2...4）。
    public var cacheKeepaliveMaxPings: Int
    /// 使用电池供电时自动暂停缓存保活（默认开启）。
    public var cacheKeepalivePauseOnBattery: Bool
    /// 本地已手动暂停缓存保活的会话 ID 集合。
    public private(set) var pausedKeepaliveSessionIds: Set<String> = []
    /// 最近一次已知的宿主机睡眠 / 锁屏 / 省电 / 电池状态。
    public private(set) var hostPresence: HostPresenceState = HostPresenceState()
    /// 任务卡片状态栏是否显示会话累计 Token 与估算费用（默认关闭）。
    public var showSessionTokenUsage: Bool
    /// 任务卡片头部上下文用量指示器的显示模式（默认仅显示百分比圆环）。
    public var contextDisplayMode: ContextDisplayMode
    /// 光学眼眸默认渲染引擎（微光扫描线光学 / 高密度精密点阵）。
    public var opticalEyeRenderEngine: OpticalEyeRenderEngine
    /// 未知 OTLP / 通用 Agent 接入时的光学眼眸兜底原型。
    public var opticalEyeFallbackArchetype: OpticalEyeFallbackArchetype
    /// 是否启用展开或悬停态下的光学眼眸视线跟随。
    public var opticalEyesGazeEnabled: Bool
    @ObservationIgnored public var onScreenPlacementChanged: (() -> Void)?
    @ObservationIgnored public var onWindowFormFactorChanged: ((WindowFormFactor) -> Void)?
    @ObservationIgnored public var onResetFloatingWindowPositionRequested: (() -> Void)?
    @ObservationIgnored public var onExpandedIntentChanged: (() -> Void)?
    @ObservationIgnored public var onMandatoryApprovalAttentionRequested: (() -> Void)?
    @ObservationIgnored public var onWindowPreferencesChanged: (() -> Void)?
    /// 展开态内容自适应高度：由 `ExpandedDrawerView` 实测内容自然高度后回调，
    /// 面板与岛体据此伸缩底边（顶边永远贴死屏幕顶部）。初始取紧凑下限，避免短内容先撑高再回缩。
    public var desiredExpandedHeight: CGFloat = NotchGeometry.minExpandedHeight
    /// Sticky Ghost Footprint（展开态高度骤缩粘性包络）：
    /// 当展开态因点击底部按钮切面（如 `拓扑 >`）或收起长折叠块导致高度骤缩时，
    /// 无限期保留收缩前的悬停高度包络（无墙钟超时悬崖），避免用户停留在原按钮位置时被突然收起；
    /// 仅在光标进入实际收缩后的卡片范围、内容重新长回/超过包络高度、或抽屉收起时解除。
    @ObservationIgnored public var expandedHeightShrinkHoldHeight: CGFloat? = nil
    public var toastMessage: String?
    public var socketPath: String
    /// 守护进程侧的 LLM 用量与缓存审计（旧版 daemon 不发送时为 nil）。
    public var llmUsage: LlmUsageSummary?
    /// 守护进程统一下发的刘海折叠态 SSOT（旧版 daemon 不发送时为 nil）。
    public var notchState: NotchPillState?

    /// v0.9：排队等待用户处理的交互请求（权限确认 / 单选多选问答）。
    /// 卡片的展示顺序会在视图层再按「当前选中项目优先」排一次。
    public var pendingInteractions: [InteractionRequest] = []
    /// 用户点收起态交互冒泡直达时，交互卡默认翻到这一条（用户可以再手动切）。
    public var focusedInteractionRequestId: String?

    /// SmartFlow 经验沉淀工坊状态。
    public var drawerMode: DrawerMode = .runtime
    public var assetCandidates: [AssetCandidate] = []
    public var selectedAssetScope: String = "all"
    public var inFlightAssetIds: Set<String> = []
    public private(set) var inFlightAssetActions: [String: AssetDecisionAction] = [:]
    private var optimisticRemovedAssets: [String: (candidate: AssetCandidate, index: Int)] = [:]
    public private(set) var inFlightAssetReviewIds: Set<String> = []
    public private(set) var assetReviewErrorByCandidateId: [String: String] = [:]
    public private(set) var assetReviewsByCandidateId: [String: AssetAiReview] = [:]
    /// Distillation v2 可观测状态：未通过原因明细、策略配置、迁移横幅、旧资产审计、预算、实时微条与未读计数。
    public private(set) var rejectedAssetCandidates: [RejectedAtomRecord] = []
    public private(set) var totalRejectedCandidateCount: Int = 0
    public private(set) var distillPolicy: DistillPolicyConfig = .default
    public private(set) var distillMigrationNotice: UpgradeMigrationNotice? = nil
    public private(set) var legacyAssetAuditFindings: [LegacyAssetAuditFinding] = []
    public private(set) var inFlightLegacyAuditIds: Set<String> = []
    public private(set) var distillIdleBudgetStatus: DistillIdleBudgetStatus? = nil
    public private(set) var liveDistillPrompts: [LiveDistillPrompt] = []
    public private(set) var unreadDistillCandidateCount: Int = 0
    public private(set) var unreadDistillCandidateIds: Set<String> = []
    public private(set) var highlightedFreshCandidateIds: Set<String> = []
    public private(set) var openAutoCaptureFeedNonce: UInt64 = 0
    @ObservationIgnored private var pendingOpenAutoCaptureFeed: Bool = false
    public private(set) var isDistillScanning: Bool = false
    public private(set) var distillScanIncludedAi: Bool = false
    public private(set) var hasMoreAiDistillPendingAfterLastRun: Bool = false
    public private(set) var distilledObservability: DistilledObservabilitySnapshot? = nil
    public private(set) var inFlightDisableAssetIds: Set<String> = []
    public private(set) var inFlightSkillEvolutionAssetIds: Set<String> = []
    public var inFlightPromoteGlobalAssetIds: Set<String> = []
    public var inFlightDemoteProjectAssetIds: Set<String> = []
    public private(set) var distillObservabilityNotice: DistillObservabilityNotice?
    public private(set) var projectRetrospective: ProjectRetrospectiveSnapshot? = nil
    public var selectedRetrospectiveProjectKey: String? = nil
    public private(set) var pendingRunRetrospectiveProjectKey: String? = nil
    public private(set) var isRefreshingRetrospectiveProjects: Bool = false
    public private(set) var inFlightRetrospectiveItemIds: Set<String> = []
    public private(set) var retrospectiveNotice: ProjectRetrospectiveNotice? = nil
    public private(set) var unreadNewlyEnabledAssetIds: Set<String> = []
    public private(set) var highlightedNewlyEnabledAssetIds: Set<String> = []
    private var hasPendingDowngradeEvolution: Bool = false
    public var unreadNewlyEnabledAssetCount: Int { unreadNewlyEnabledAssetIds.count }
    public var activeDistilledRuleCount: Int { distilledObservability?.summary.totalActive ?? 0 }
    public var attentionDistilledRuleCount: Int { distilledObservability?.summary.attentionCount ?? 0 }
    public var isLocalDistillRefreshing: Bool { isDistillScanning && !distillScanIncludedAi }
    public var isAiDistillRunning: Bool { isDistillScanning && distillScanIncludedAi }
    /// 首次展开 3 步微型气泡引导当前步骤（nil 表示未激活）。
    /// 用户主动关闭的缓存 AI 解读内容签名（按 waveId 索引，内容未变前跨收起/展开持续隐藏）。
    public private(set) var dismissedAiNarrativeSignatures: [String: String] = [:]
    public var activeOnboardingStep: OnboardingGuideStep? = nil

    /// 七源（Claude Code / Codex / WorkBuddy / Antigravity / Pi / DeepSeek Harness / Copilot）监听开关、Hook 与效能增强包状态。
    public static let defaultAgentSources: [AgentSourceStatus] = [
        AgentSourceStatus(
            id: ManagedAgentSourceId.claudeCode.rawValue,
            monitoringEnabled: true,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false,
            hookConfigPath: "~/.claude/settings.json",
            harnessPackSupported: true,
            harnessPackInstalled: false,
            harnessPackPath: "~/.claude/CLAUDE.md"
        ),
        AgentSourceStatus(
            id: ManagedAgentSourceId.codex.rawValue,
            monitoringEnabled: true,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false,
            hookConfigPath: "~/.codex/hooks.json",
            harnessPackSupported: true,
            harnessPackInstalled: false,
            harnessPackPath: "~/.codex/AGENTS.md"
        ),
        AgentSourceStatus(
            id: ManagedAgentSourceId.workbuddy.rawValue,
            monitoringEnabled: true,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false,
            hookConfigPath: "~/.workbuddy/settings.json",
            harnessPackSupported: true,
            harnessPackInstalled: false,
            harnessPackPath: "~/.workbuddy/AGENTS.md"
        ),
        AgentSourceStatus(
            id: ManagedAgentSourceId.antigravity.rawValue,
            monitoringEnabled: true,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false,
            hookConfigPath: "~/.gemini/antigravity",
            harnessPackSupported: false,
            harnessPackInstalled: false,
            harnessPackPath: nil
        ),
        AgentSourceStatus(
            id: ManagedAgentSourceId.pi.rawValue,
            monitoringEnabled: true,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false,
            hookConfigPath: "~/.pi/agent/extensions",
            harnessPackSupported: true,
            harnessPackInstalled: false,
            harnessPackPath: "~/.pi/agent/AGENTS.md"
        ),
        AgentSourceStatus(
            id: ManagedAgentSourceId.dsh.rawValue,
            monitoringEnabled: true,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false,
            hookConfigPath: "~/.dsh/hooks.json",
            harnessPackSupported: true,
            harnessPackInstalled: false,
            harnessPackPath: "~/.dsh/AGENTS.md"
        ),
        AgentSourceStatus(
            id: ManagedAgentSourceId.copilot.rawValue,
            monitoringEnabled: true,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false,
            hookConfigPath: "~/.copilot/hooks/vigil.json",
            harnessPackSupported: true,
            harnessPackInstalled: false,
            harnessPackPath: "~/.copilot/copilot-instructions.md"
        ),
    ]
    public private(set) var agentSources: [AgentSourceStatus] = PulseStore.defaultAgentSources
    public private(set) var antigravityAXHealth: AdapterHealthStatus? = nil
    public private(set) var lastSourceControlResult: SourceControlResult?
    public private(set) var inFlightSourceIds: Set<String> = []
    public private(set) var inFlightHarnessPackIds: Set<String> = []
    public private(set) var inFlightHookCleanupKeys: Set<String> = []

    /// 能效工坊（Phase 4C）状态、单按钮局部 loading 集合与反馈文案。
    public private(set) var harnessWorkshop: HarnessWorkshopSnapshot?
    public private(set) var inFlightPlaybookKeys: Set<String> = []
    public private(set) var harnessWorkshopFeedbackMessage: String?
    public private(set) var isBatchApplyingPlaybooks: Bool = false
    public private(set) var batchPlaybookTotalCount: Int = 0
    public private(set) var batchPlaybookCompletedCount: Int = 0

    /// 托管与卸载（Phase 5）白盒资产清单、局部 loading 与操作反馈。
    public private(set) var managedArtifacts: ManagedArtifactsSnapshot?
    public private(set) var isManagedArtifactsRefreshing: Bool = false
    public private(set) var inFlightManagedArtifactAction: String?
    public private(set) var managedArtifactsFeedbackMessage: String?
    public private(set) var managedArtifactsFeedbackIsError: Bool = false

    /// Token 耗能解剖最新快照（断开重连时保留缓存，避免闪烁）。
    public private(set) var costAudit: CostAuditSnapshot?

    /// 统一外部模型接入与路由配置状态。
    public var llmConfig: LlmConfigSnapshot?
    public var isLlmConfigSaving: Bool = false
    public var isLlmConfigTesting: Bool = false
    public var lastLlmSaveFeedback: (ok: Bool, message: String)?
    public var lastLlmTestResult: LlmConnectivityTestResult?
    public var testingLlmTargetKey: String?
    /// Vigil 自身 AI 调用全链路透明审计快照。
    public var llmUsageAudit: LlmUsageAuditSnapshot?
    public var isLoadingLlmUsageAudit: Bool = false

    /// 审批决策简报审计与会话同类放行规则。
    public private(set) var approvalAudit: ApprovalAuditSnapshot = .empty
    public private(set) var lastApprovalRuleNotice: String?

    /// Phase 3 (P5): 正在执行快照回退 / 撤销回退的波次 ID 集合。
    public private(set) var checkpointBusyWaveIds: Set<String> = []
    /// Phase 5 (S4): 正在执行无窗实时纠偏或平台评论操作的工作区 cwd 集合。
    public private(set) var headlessControlBusyCwds: Set<String> = []
    /// Phase 6A: 按 `cwd + sessionId` 隔离的实时纠偏忙态键集合，防止同目录多会话互相锁死按钮。
    public private(set) var steeringBusyKeys: Set<String> = []
    /// Phase 6B: Worktree 创建 / 差异检查 / 合回 / 清理忙态路径集合与最近一次回执。
    public private(set) var worktreeBusyPaths: Set<String> = []
    public private(set) var lastWorktreeActionResult: WorktreeActionResult?
    public private(set) var lastCreatedWorktreePath: String?
    public private(set) var lastCreatedWorktreeBranch: String?
    public private(set) var lastCreatedWorktreeHandoff: String?

    /// Phase 7A: 离桌值守与远程/本地通知配置、实时在桌状态与测试回执。
    public private(set) var remoteNotifyConfig: RemoteNotifyConfig = .default
    public private(set) var currentPresenceState: String = "active"
    public private(set) var notifyActionBusy: Bool = false
    public private(set) var notifyFeedbackMessage: String?
    public private(set) var notifyFeedbackIsError: Bool = false
    public private(set) var lastNotifyTestResults: [OutboundChannelDispatchResult] = []
    /// Phase 7B: 已推送至远程值守/审批渠道的交互请求状态（按 requestId 索引）。
    public private(set) var remoteNotifiedByRequestId: [String: InteractionRemoteNotifiedPayload] = [:]

    /// 本地 Daemon 生命周期探测与批量 Hook 安装状态。
    public private(set) var daemonProbe: DaemonInstallationProbe = DaemonInstallationProbe(
        nodePath: nil,
        cliPath: nil,
        workingDirectory: nil,
        launchAgentPlistPath: DaemonLifecycleManager.defaultLaunchAgentPlistPath(),
        launchAgentInstalled: false,
        launchAgentLoaded: false
    )
    public private(set) var isDaemonActionInFlight: Bool = false
    public private(set) var lastDaemonActionNotice: String? = nil
    public private(set) var isBatchHookInstallInFlight: Bool = false

    public struct PersistedHygieneSnoozeRecord: Codable, Equatable, Sendable {
        public let mode: String
        public let compactionCountAtSuppression: Int
        public let untilTurn: Int?
        public let untilTimestampMs: Double?
        public let suppressedContextRatio: Double?
        public let suppressedSeverityRaw: String?
        public let recordedAtMs: Double

        public init(
            mode: String,
            compactionCountAtSuppression: Int = 0,
            untilTurn: Int? = nil,
            untilTimestampMs: Double? = nil,
            suppressedContextRatio: Double? = nil,
            suppressedSeverityRaw: String? = nil,
            recordedAtMs: Double = Date().timeIntervalSince1970 * 1000.0
        ) {
            self.mode = mode
            self.compactionCountAtSuppression = compactionCountAtSuppression
            self.untilTurn = untilTurn
            self.untilTimestampMs = untilTimestampMs
            self.suppressedContextRatio = suppressedContextRatio
            self.suppressedSeverityRaw = suppressedSeverityRaw
            self.recordedAtMs = recordedAtMs
        }
    }

    /// Session Hygiene 换窗体检持久化静默/冷却状态（乐观抑制 + 同步至 daemon）。
    public private(set) var hygieneSnoozeRecords: [String: PersistedHygieneSnoozeRecord] = [:]
    public var snoozedHygieneUntilTurn: [String: Int] = [:]
    public private(set) var hygieneCompletionPeekShownSessionIds: Set<String> = []
    public var cleanedHygieneSessionIds: Set<String> = []
    @ObservationIgnored private var cleanedHygienePathsBySessionId: [String: Set<String>] = [:]
    @ObservationIgnored private var pendingHygieneSnoozeRollbacks: [String: (sessionId: String, previousRecord: PersistedHygieneSnoozeRecord?, previousUntilTurn: Int?)] = [:]

    /// 免疫追溯轻量状态（按 traceId 索引，按需查询判定依据与记录误报反馈）。
    public private(set) var immuneTraceDetails: [String: ImmuneTraceDetailDTO] = [:]
    public private(set) var immuneTraceFeedbackById: [String: String] = [:]
    public private(set) var loadingImmuneTraceIds: Set<String> = []

    /// M6.5: 全盘上下文消融体检与会话维度换窗审计状态。
    public private(set) var contextAblationSnapshot: ContextAblationSnapshot?
    public private(set) var isContextAblationLoading: Bool = false
    public private(set) var contextAblationActionAssetId: String?
    public private(set) var contextAblationBannerMessage: String?
    public private(set) var hygieneSessionAudit: SessionHygieneAuditSnapshot?
    public private(set) var isHygieneSessionAuditLoading: Bool = false
    public var hygieneSessionAuditWindowDays: Int = 14

    /// 上下文容量与自动整理策略（由后台 SSOT 计算与同步）。
    public private(set) var contextPolicy: ContextPolicySnapshot?
    public private(set) var isContextPolicyLoading: Bool = false
    public private(set) var inFlightContextPolicyKeys: Set<String> = []
    public private(set) var contextPolicyFeedbackMessage: String?
    public private(set) var contextPolicyFeedbackIsError: Bool = false

    /// 无头自动整理审计快照（由后台 SSOT 持久化与下发）。
    public private(set) var autoCompactAudit: AutoCompactAuditSnapshot?
    public var autoCompactAuditWindowDays: Int = 14
    public private(set) var isAutoCompactAuditLoading: Bool = false

    /// 缓存保活审计快照（由后台 SSOT 持久化与下发）。
    public private(set) var cacheKeepaliveAudit: CacheKeepaliveAuditSnapshot? = nil
    public var cacheKeepaliveAuditWindowDays: Int = 14
    public private(set) var isCacheKeepaliveAuditLoading: Bool = false
    /// Antigravity 极简保活 Sidecar 一键安装/卸载状态与反馈。
    public private(set) var isCacheKeepaliveSidecarBusy: Bool = false
    public private(set) var cacheKeepaliveSidecarFeedback: String? = nil

    /// 本地 Loopback OTLP/HTTP 通用接收器状态（M9.1）。
    public private(set) var otlpReceiverStatus: OtlpReceiverStatus?
    public private(set) var isOtlpReceiverUpdating: Bool = false
    public private(set) var updatingOtlpToolId: String? = nil
    public private(set) var otlpReceiverError: String?

    /// 命令卡死检测灵敏度与免打扰规则（默认仅确定性卡死，支持 0ms 乐观隐藏）。
    public private(set) var commandSloSensitivity: CommandStallSensitivity = .strictDeadlockOnly
    public private(set) var commandSloOverrides: [CommandSloOverrideEntry] = []
    public private(set) var locallyDismissedCommandAlertKeys: Set<String> = []

    /// 全本机 Coding Agent Hook 盘点与冲突治理状态。
    public private(set) var localHooksSnapshot: LocalHooksSnapshot? = nil
    public private(set) var isLocalHooksLoading: Bool = false
    public private(set) var inFlightLocalHookIds: Set<String> = []
    public private(set) var localHooksFeedbackMessage: String? = nil
    public private(set) var localHooksFeedbackIsError: Bool = false

    /// M7: 多锚点飞行记录仪状态与免疫规则晋升运行模式（缓存上限受控）。
    public var flightTimelinesByKey: [String: FlightTimelineSnapshot] = [:]
    public var flightAnchorDiffsById: [String: FlightAnchorDiffResult] = [:]
    public var flightBusyAnchorIds: Set<String> = []
    public var flightLastFeedbackMessage: String?
    public var pendingFlightPeerConflict: PendingFlightPeerConflict? = nil
    public var immuneAuditSummary: ImmuneAuditSummarySnapshotDTO?
    public var immuneRuleModes: ImmuneRuleModeMapDTO = .default
    public var steeringAutonomyMode: SteeringAutonomyMode = .assist
    var pendingDeniedRuleDraft: PolicyRulePrefillDraft? = nil
    public var pendingExpandRetrospectiveSection: Bool = false

    /// Phase 1.4: 情境轻提示 7 天静默状态与后台节流预水合时间戳。
    public private(set) var jitSnoozeUntilByKind: [JitTriggerKind: TimeInterval] = [:]
    public internal(set) var lastContextAblationPrehydrateAt: Date? = nil
    public internal(set) var lastImmuneAuditPrehydrateAt: Date? = nil
    internal var pendingSettingsOpenRequest: PendingSettingsOpenRequest? = nil

    internal static let contextAblationPrehydrateIntervalSeconds: TimeInterval = 6 * 3600
    internal static let immuneAuditPrehydrateIntervalSeconds: TimeInterval = 30 * 60
    internal static let maxCachedImmuneTraceDetails = 64
    internal static let maxCachedImmuneTraceFeedback = 128
    internal static let maxCleanedHygieneSessions = 64

    public var pendingWorkflowRecommendations: [HarnessPlaybookItem] {
        let targets = HarnessWorkshopRecommendationHelper.pendingRecommendations(from: harnessWorkshop)
        let recommendedIds = Set(targets.map(\.playbookId))
        guard !recommendedIds.isEmpty, let playbooks = harnessWorkshop?.playbooks else {
            return []
        }
        return playbooks.filter { item in
            recommendedIds.contains(item.id) && !(item.cases ?? []).isEmpty
        }
    }

    public var immuneReadyCount: Int {
        guard let summary = immuneAuditSummary else { return 0 }
        return ImmuneGraduationPresentation.ruleMetas.filter { meta in
            immuneRuleModes[meta.ruleId] == .shadow
                && (ImmuneGraduationPresentation.stats(for: meta.ruleId, in: summary)?.readyForGraduation == true)
        }.count
    }

    /// 进程内暂隐「旧版常驻 Pi 插件提醒」的工作区 ID 集合（不落盘）。
    public var dismissedStalePiBeaconWorkspaceIds: Set<String> = []

    public func dismissStalePiBeaconHint(workspaceId: String) {
        dismissedStalePiBeaconWorkspaceIds.insert(workspaceId)
    }

    public func isStalePiBeaconHintDismissed(workspaceId: String) -> Bool {
        dismissedStalePiBeaconWorkspaceIds.contains(workspaceId)
    }

    /// 灵动岛旁路 `/btw` 轻量问答内存会话表（按 waveId 隔离，阅后即焚不落盘，上限 24 条）。
    public private(set) var btwSessionsByWaveId: [String: BtwWaveSessionState] = [:]

    private static let maxCachedFlightTimelines = 20
    private static let maxCachedFlightDiffs = 16
    private static let maxCachedBtwSessions = 24
    public static let maxBtwHistoryTurns = 3
    private static let btwAskTimeoutNanoseconds: UInt64 = 35_000_000_000

    // MARK: - Private wiring

    @ObservationIgnored private let client: PulseSocketClient

    /// 当前已连接的后台守护进程 PID（供菜单栏资源监控条按需采样使用）。
    public var connectedDaemonPid: pid_t? { client.connectedPeerPid }
    @ObservationIgnored private let userDefaults: UserDefaults
    @ObservationIgnored private let soundManager: VigilSoundManager
    @ObservationIgnored private let sceneMonitor: SceneMuteMonitor
    @ObservationIgnored private let localNotificationManager: LocalNotificationManager
    @ObservationIgnored public var idleSecondsProvider: () -> Double
    @ObservationIgnored public var onNotificationActivated: (() -> Void)?
    @ObservationIgnored internal var onOpenSettingsRequested: ((PendingSettingsOpenRequest) -> Void)?
    @ObservationIgnored private var settingsOpenRequestNonce: Int = 0
    @ObservationIgnored nonisolated(unsafe) private var backgroundPrehydrationTask: Task<Void, Never>?
    @ObservationIgnored private let guardConfigURL: URL?
    @ObservationIgnored private(set) var isRunning = false
    @ObservationIgnored private var presenceTimerTask: Task<Void, Never>?
    @ObservationIgnored private var activeNotifyRequestId: String?
    @ObservationIgnored private var activeNotifyRequestIsUpdate: Bool = false
    @ObservationIgnored private var notifyActionTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var inFlightSourceTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var inFlightHarnessPackTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var inFlightHookCleanupTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var inFlightPlaybookTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var assetReviewTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var distillScanTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var pendingAuthorizeDistillRequestId: String?
    @ObservationIgnored private var authorizeDistillFallbackTask: Task<Void, Never>?
    @ObservationIgnored private var checkpointTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var checkpointCallbacksByRequestId: [String: (Bool) -> Void] = [:]
    @ObservationIgnored private var checkpointRequestIdByWaveId: [String: String] = [:]
    @ObservationIgnored private var worktreeTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var worktreeBusyKeyByRequestId: [String: String] = [:]
    @ObservationIgnored private var worktreeCreateContextByRequestId: [String: WorktreeCreateContext] = [:]
    @ObservationIgnored private var headlessControlTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var headlessControlBusyKeyByRequestId: [String: String] = [:]
    @ObservationIgnored private var headlessControlCwdByRequestId: [String: String] = [:]
    @ObservationIgnored private var headlessControlCallbacksByRequestId: [String: (Bool) -> Void] = [:]
    @ObservationIgnored private var headlessSteerAttachmentMetaByRequestId: [String: (attachmentCount: Int, isAttachmentOnly: Bool, allImages: Bool)] = [:]
    @ObservationIgnored private var previousPendingSteeringByWaveKey: [String: PendingSteeringSnapshot] = [:]
    @ObservationIgnored private var userClearedSteeringUntilByKey: [String: Date] = [:]
    @ObservationIgnored private var managedArtifactsActionTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var managedArtifactsRefreshTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var legacyAuditActionTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var skillEvolutionTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var promoteGlobalTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var demoteProjectTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var pendingBatchHookInstallSourceIds: Set<String> = []
    @ObservationIgnored private var batchHookInstallTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var daemonProbeTask: Task<Void, Never>?
    @ObservationIgnored private var hasAttemptedAutoStartDaemon = false
    @ObservationIgnored private var autoStartDaemonTask: Task<Void, Never>?
    @ObservationIgnored private var activeLlmSaveRequestId: String?
    @ObservationIgnored private var activeLlmTestRequestId: String?
    @ObservationIgnored private var llmSaveTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var llmTestTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var llmUsageAuditTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var immuneTraceTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var immuneTraceDetailOrder: [String] = []
    @ObservationIgnored private var immuneTraceFeedbackOrder: [String] = []
    @ObservationIgnored private var cleanedHygieneSessionOrder: [String] = []
    @ObservationIgnored private var previousImmuneFeedbackById: [String: String] = [:]
    @ObservationIgnored private var immuneFeedbackTimeoutTasksByRequestId: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var immuneFeedbackRequestMetaByRequestId: [String: (traceId: String, previousValue: String)] = [:]
    @ObservationIgnored private var contextAblationTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var contextAblationActionTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var hygieneSessionAuditTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var contextPolicyRefreshTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var contextPolicyActionTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var contextPolicyFeedbackTask: Task<Void, Never>?
    @ObservationIgnored private var autoCompactAuditTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var cacheKeepaliveAuditTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var cacheKeepaliveSidecarTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var otlpReceiverUpdateTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var localHooksRefreshTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var localHooksMutateTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var flightTimelineCacheOrder: [String] = []
    @ObservationIgnored private var flightDiffCacheOrder: [String] = []
    @ObservationIgnored private var flightRollbackCallbacksByRequestId: [String: (WaveCheckpointRollbackResultDTO) -> Void] = [:]
    @ObservationIgnored private var flightRollbackAnchorIdByRequestId: [String: String] = [:]
    @ObservationIgnored private var flightRollbackRequestMetaById: [String: (cwd: String, waveId: String?, checkpointId: String)] = [:]
    @ObservationIgnored private var flightRollbackTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var btwTimeoutTasksByWaveId: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var btwSessionOrder: [String] = []
    @ObservationIgnored private var pendingPlaybookBatchQueue: [HarnessPlaybookBatchTarget] = []
    @ObservationIgnored private var activeBatchPlaybookKey: String?
    @ObservationIgnored private var batchHadError: Bool = false
    @ObservationIgnored private var batchLastErrorMessage: String?
    @ObservationIgnored private var toastGeneration = 0
    @ObservationIgnored private var toastTask: Task<Void, Never>?
    @ObservationIgnored private var deniedRuleDraftTask: Task<Void, Never>?
    @ObservationIgnored private var distillObservabilityNoticeTask: Task<Void, Never>?
    @ObservationIgnored private var retrospectiveNoticeTask: Task<Void, Never>?
    /// 已经冒过泡 / 已经展开展示过的告警指纹，避免同一条报错反复弹。
    @ObservationIgnored private var seenAlertBannerIds: Set<String> = []
    @ObservationIgnored private var alertBannerGeneration = 0
    @ObservationIgnored private var alertBannerTask: Task<Void, Never>?
    /// 待处理交互请求的过期清扫间隔（秒）：避免一张早已超时的卡一直钉在岛上。
    private static let interactionSweepIntervalSeconds: Double = 5
    @ObservationIgnored private var interactionSweepTask: Task<Void, Never>?
    /// 是否由新到达的交互请求自动展开（仅自动展开且未钉住时，全部处理完才自动收起）。
    @ObservationIgnored private var autoExpandedForInteraction = false
    /// 已经触发过自动展开逻辑的交互请求 ID，防止快照重发同一请求时强行抢回展开态。
    @ObservationIgnored private var seenInteractionIds: Set<String> = []
    /// 用户已在灵动岛上明确响应过的交互请求 ID，避免后续从队列移除时误弹「外部已处理」提示。
    @ObservationIgnored private var userRespondedInteractionIds: Set<String> = []
    /// Antigravity 切到前台时被静默隐藏的原生 AX 请求 ID，切回后台时用于保持 seen 状态免重复响铃。
    @ObservationIgnored private var foregroundSuppressedNativeAxIds: Set<String> = []
    /// 是否由宿主原生「等待用户确认」自动展开（仅自动展开且未钉住时，恢复运行/结束后自动收起）。
    @ObservationIgnored private var autoExpandedForWaitingUser = false
    /// 已经触发过自动展开的原生等待指纹，防止用户手动收起后在同一次等待中被反复强弹。
    @ObservationIgnored private var seenWaitingUserAutoExpandIds: Set<String> = []
    @ObservationIgnored private var lastAutoExpandAt: Date?
    @ObservationIgnored private var recentlyRespondedInteractionAtBySession: [String: Date] = [:]
    private static let recentlyRespondedWaitingGraceSeconds: TimeInterval = 2.5
    @ObservationIgnored private var workspaceIdBeforeInteractionAutoFocus: String?
    @ObservationIgnored private var axApprovalBridge: AntigravityAXApprovalBridge?
    @ObservationIgnored private var rawSessions: [LiveSessionSnapshot] = []
    @ObservationIgnored private var rawWorkspaces: [WorkspaceSummary] = []
    /// 顶部项目 Tab 稳定槽位表：按首次出现顺序锁定 key，避免后台心跳/启停重排导致 Tab 跳位。
    @ObservationIgnored private var stableWorkspaceOrderKeys: [String] = []
    @ObservationIgnored private(set) var mountedCleanAntigravitySessionIds: Set<String> = []
    @ObservationIgnored private(set) var allMountedAntigravitySessionIds: Set<String> = []
    @ObservationIgnored private var lastNonEmptyMountedAntigravityIds: Set<String> = []
    @ObservationIgnored private var lastNonEmptyMountedAntigravityAt: Date?
    internal static let mountedAntigravityEmptyDebounceSeconds: TimeInterval = 4.0
    @ObservationIgnored private var mountedApprovalAntigravitySessionIds: Set<String> = []
    @ObservationIgnored private(set) var isAntigravityTurboMode: Bool = false
    @ObservationIgnored internal var frontmostAppOverrideForTesting: (bundleId: String?, appName: String?)?
    @ObservationIgnored nonisolated(unsafe) private var frontmostAppObserver: NSObjectProtocol?
    @ObservationIgnored private var lastSentFocusSignature: String?
    @ObservationIgnored private var lastSentFocusAt: Date?
    internal static let focusKeepaliveIntervalSeconds: TimeInterval = 60
    @ObservationIgnored private var lastSentWorkspaceDisplayConfigSignature: String?
    @ObservationIgnored private var lastSentRuntimeGuardrailConfigSignature: String?
    @ObservationIgnored private var lastSentHostPresence: HostPresenceState?
    @ObservationIgnored private let hostPresenceMonitor = HostPresenceMonitor()
    @ObservationIgnored private var lastSentFocusFilterSignature: String?
    @ObservationIgnored private var hasSyncedFocusFilterOnSnapshot = false

    var rawSessionsForAxBridge: [LiveSessionSnapshot] { rawSessions }

    private struct ObservedRunningUnit: Equatable {
        let unitKey: String
        let workspaceId: String
        let externalTaskKey: String?
        let externalTaskId: String?
        let externalTaskTitle: String?
    }

    private struct PendingSteeringSnapshot: Equatable {
        let isRunning: Bool
        let summary: PendingHeadlessSteeringSummary
    }

    private struct WorktreeCreateContext {
        let projectName: String
        let sourceCwd: String
        let goal: String?
        let conflictingFiles: [String]
    }

    @ObservationIgnored private var hasSeededRunningUnits = false
    @ObservationIgnored private var observedRunningUnits: [String: ObservedRunningUnit] = [:]
    @ObservationIgnored private var seenCompletedSignatures: Set<String> = []
    @ObservationIgnored private var completionPeekGeneration = 0
    @ObservationIgnored private var completionPeekTask: Task<Void, Never>?
    @ObservationIgnored private var isCompletionPeekHovered = false
    @ObservationIgnored private var recentActionReceipt: CompletionPeekState?
    @ObservationIgnored private var hasSeededRedAlertWorkspaces = false
    @ObservationIgnored private var previousRedAlertWorkspaceIds: Set<String> = []
    @ObservationIgnored private var activeFlightDiffPreviewTarget: (cwd: String, projectName: String, anchor: FlightAnchorEntry)?
    @ObservationIgnored private var flightDiffPreviewTimeoutTask: Task<Void, Never>?

    private static var isRunningUnderXCTest: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    /// 应用启动基准时间戳（毫秒），避免对重启前早已失败的历史旧会话误触发自动重试。
    @ObservationIgnored public let appStartedAtMs: Double = Date().timeIntervalSince1970 * 1000
    public nonisolated static let nativeAxRequestPrefix = "agy-ax:"

    /// 当前是否存在必须由用户在 Vigil 中显式拍板的内置门禁审批（如 `git push` / 高危命令 / 仓库门禁）。
    /// 只要存在此类待确认请求，灵动岛绝不能因外部点击、切去查代码或自动隐藏而静默消失。
    public var hasMandatoryPendingInteraction: Bool {
        pendingInteractions.contains(where: \.requiresMandatoryConfirmation)
    }

    /// 是否处于自动弹出后的保护窗口（1.6 秒内屏蔽意外的外部点击收起）。
    public var isWithinAutoExpandGracePeriod: Bool {
        guard let lastAutoExpandAt else { return false }
        return Date().timeIntervalSince(lastAutoExpandAt) < 1.6
    }

    /// 是否由原生「等待确认」自动展开或正在进行交互引导（防止鼠标在岛外时被 hover 定时器秒收起）。
    public var shouldHoldForAutoExpandedAttention: Bool {
        autoExpandedForWaitingUser || activeOnboardingStep != nil
    }

    // MARK: - Init

    public init(
        socketPath: String = PulseSocketClient.defaultSocketPath(),
        client: PulseSocketClient? = nil,
        userDefaults: UserDefaults = .standard,
        soundManager: VigilSoundManager? = nil,
        guardConfigURL: URL? = nil,
        sceneMonitor: SceneMuteMonitor? = nil,
        localNotificationManager: LocalNotificationManager? = nil,
        idleSecondsProvider: (() -> Double)? = nil
    ) {
        self.socketPath = socketPath
        self.client = client ?? PulseSocketClient(socketPath: socketPath)
        self.userDefaults = userDefaults
        let resolvedSoundManager = soundManager ?? .shared
        self.soundManager = resolvedSoundManager
        self.sceneMonitor = sceneMonitor ?? resolvedSoundManager.sceneMonitor
        self.localNotificationManager = localNotificationManager ?? .shared
        self.idleSecondsProvider = idleSecondsProvider ?? { SceneMuteMonitor.systemIdleSeconds() }
        self.guardConfigURL = guardConfigURL
        self.screenPlacementMode = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.screenPlacement,
            defaultValue: .followMouse
        )
        self.windowFormFactor = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.windowFormFactor,
            defaultValue: .notch
        )
        self.floatingWindowAlwaysOnTop = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.floatingWindowAlwaysOnTop,
            defaultValue: true
        )
        self.floatingBarExpandGesture = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.floatingBarExpandGesture,
            defaultValue: .doubleClick
        )
        self.floatingWindowAutoShadeOnClickOutside = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.floatingWindowAutoShadeOnClickOutside,
            defaultValue: false
        )
        self.floatingWindowMagneticSnapEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.floatingWindowMagneticSnapEnabled,
            defaultValue: true
        )
        self.hoverToExpandEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.hoverToExpandEnabled,
            defaultValue: true
        )
        self.hoverExpandDelayPreset = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.hoverExpandDelayPreset,
            defaultValue: .standard
        )
        self.isPinned = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.isPinned,
            defaultValue: false
        )
        self.autoExpandOnApproval = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.autoExpandOnApproval,
            defaultValue: true
        )
        self.completionPeekEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.completionPeekEnabled,
            defaultValue: true
        )
        self.completionPeekDurationPreset = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.completionPeekDurationPreset,
            defaultValue: .standard
        )
        self.hygieneOverloadPeekEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.hygieneOverloadPeekEnabled,
            defaultValue: true
        )
        self.alertBannerEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.alertBannerEnabled,
            defaultValue: true
        )
        self.alertBannerDurationPreset = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.alertBannerDurationPreset,
            defaultValue: .standard
        )
        self.allowBackgroundTabSwitchApproval = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.allowBackgroundTabSwitchApproval,
            defaultValue: false
        )
        self.restorePanelAfterBackgroundApproval = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.restorePanelAfterBackgroundApproval,
            defaultValue: true
        )
        self.autoRetryEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.autoRetryEnabled,
            defaultValue: true
        )
        let resolvedRetryLimitPreset: AutoRetryLimitPreset = Self.readIntEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.autoRetryLimitPreset,
            defaultValue: .three
        )
        self.autoRetryLimitPreset = resolvedRetryLimitPreset
        let loadedAutoRetryAudit = Self.readAutoRetryAuditSnapshot(from: userDefaults)
        if !Self.isRunningUnderXCTest,
           !userDefaults.bool(forKey: VigilPreferenceKeys.autoRetryAuditBootstrappedFromTrace),
           loadedAutoRetryAudit.totalTriggeredCount == 0 {
            let bootstrapped = Self.bootstrapAutoRetryAuditFromTraceLogs(
                defaultMaxAttempts: resolvedRetryLimitPreset.rawValue
            )
            if bootstrapped.totalTriggeredCount > 0 {
                self.autoRetryAudit = bootstrapped
                Self.persistAutoRetryAuditSnapshot(bootstrapped, to: userDefaults)
            } else {
                self.autoRetryAudit = loadedAutoRetryAudit
            }
            userDefaults.set(true, forKey: VigilPreferenceKeys.autoRetryAuditBootstrappedFromTrace)
        } else {
            self.autoRetryAudit = loadedAutoRetryAudit
        }
        self.foregroundDeferralMode = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.foregroundDeferralMode,
            defaultValue: .all
        )
        self.completedTabRetentionPreset = Self.readIntEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.completedTabRetentionMinutes,
            defaultValue: .twoHours
        )
        self.maxWorkspaceTabsPreset = Self.readIntEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.maxWorkspaceTabs,
            defaultValue: .unlimited
        )
        let savedPinnedWorkspaceIds = userDefaults.stringArray(forKey: VigilPreferenceKeys.pinnedWorkspaceIds) ?? []
        self.pinnedWorkspaceIds = Set(
            savedPinnedWorkspaceIds
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )
        self.runtimeGuardrailHintsEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.runtimeGuardrailHintsEnabled,
            defaultValue: false
        )
        self.dangerousCommandGuardEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.dangerousCommandGuardEnabled,
            defaultValue: false
        )
        self.headlessGitGuardEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.headlessGitGuardEnabled,
            defaultValue: true
        )
        self.agyIslandQuestionReplyEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.agyIslandQuestionReplyEnabled,
            defaultValue: true
        )
        self.preventInteractiveHangEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.preventInteractiveHangEnabled,
            defaultValue: true
        )
        self.preventRunawayCommandEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.preventRunawayCommandEnabled,
            defaultValue: true
        )
        self.secretGuardEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.secretGuardEnabled,
            defaultValue: true
        )
        self.coldCacheAlertEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.coldCacheAlertEnabled,
            defaultValue: true
        )
        self.cacheKeepaliveEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.cacheKeepaliveEnabled,
            defaultValue: true
        )
        if userDefaults.object(forKey: VigilPreferenceKeys.cacheKeepaliveMaxPings) == nil {
            self.cacheKeepaliveMaxPings = 3
        } else {
            let storedMaxPings = userDefaults.integer(forKey: VigilPreferenceKeys.cacheKeepaliveMaxPings)
            self.cacheKeepaliveMaxPings = min(max(storedMaxPings, 2), 4)
        }
        self.cacheKeepalivePauseOnBattery = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.cacheKeepalivePauseOnBattery,
            defaultValue: true
        )
        // 存量用户一次性迁移：默认关闭「卡片显示会话 Token 消耗」，
        // 迁移完成后保留用户后续手动开启的偏好。
        if !userDefaults.bool(forKey: VigilPreferenceKeys.migratedCardDisplayOptionalMetricsOffV1) {
            userDefaults.set(false, forKey: VigilPreferenceKeys.showSessionTokenUsage)
            userDefaults.set(true, forKey: VigilPreferenceKeys.migratedCardDisplayOptionalMetricsOffV1)
        }
        self.showSessionTokenUsage = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.showSessionTokenUsage,
            defaultValue: false
        )
        self.contextDisplayMode = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.contextDisplayMode,
            defaultValue: .ringPercent
        )
        self.opticalEyeRenderEngine = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.opticalEyeRenderEngine,
            defaultValue: .scanline
        )
        self.opticalEyeFallbackArchetype = Self.readRawEnum(
            from: userDefaults,
            forKey: VigilPreferenceKeys.opticalEyeFallbackArchetype,
            defaultValue: .prime
        )
        self.opticalEyesGazeEnabled = Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.opticalEyesGazeEnabled,
            defaultValue: true
        )
        let initialGuardConfigURL = guardConfigURL ?? (Self.isRunningUnderXCTest
            ? nil
            : FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".agentpulse/guard-config.json", isDirectory: false))
        self.immuneRuleModes = Self.readImmuneRuleModes(from: initialGuardConfigURL)
        self.steeringAutonomyMode = Self.readSteeringAutonomyMode(from: initialGuardConfigURL)
        self.trustedProjects = Self.readGuardProjectPaths(
            from: initialGuardConfigURL,
            key: "trustedProjects"
        ) ?? Self.normalizeGuardProjectPaths(
            userDefaults.stringArray(forKey: VigilPreferenceKeys.trustedProjects) ?? []
        )
        self.dangerousCommandExcludeProjects = Self.readGuardProjectPaths(
            from: initialGuardConfigURL,
            key: "dangerousCommandExcludeProjects"
        ) ?? Self.normalizeGuardProjectPaths(
            userDefaults.stringArray(forKey: VigilPreferenceKeys.dangerousCommandExcludeProjects) ?? []
        )
        self.gitPushAndReleaseGuardEnabled = Self.readGuardBoolField(
            from: initialGuardConfigURL,
            key: "gitPushAndReleaseGuardEnabled"
        ) ?? Self.readBool(
            from: userDefaults,
            forKey: VigilPreferenceKeys.gitPushAndReleaseGuardEnabled,
            defaultValue: false
        )
        self.gitPushAndReleaseExcludeProjects = Self.readGuardProjectPaths(
            from: initialGuardConfigURL,
            key: "gitPushAndReleaseExcludeProjects"
        ) ?? Self.normalizeGuardProjectPaths(
            userDefaults.stringArray(forKey: VigilPreferenceKeys.gitPushAndReleaseExcludeProjects) ?? []
        )
        var initialJitSnooze: [JitTriggerKind: TimeInterval] = [:]
        for kind in JitTriggerKind.allCases {
            let until = userDefaults.double(forKey: kind.userDefaultsKey)
            if until > 0 {
                initialJitSnooze[kind] = until
            }
        }
        self.jitSnoozeUntilByKind = initialJitSnooze
        self.hygieneSnoozeRecords = Self.readHygieneSnoozeRecords(from: userDefaults)
        for (sessionId, record) in self.hygieneSnoozeRecords where record.mode == "cooldown" {
            if let untilTurn = record.untilTurn {
                self.snoozedHygieneUntilTurn[sessionId] = untilTurn
            }
        }
        self.hygieneCompletionPeekShownSessionIds = Self.readHygieneCompletionPeekShownSessionIds(from: userDefaults)
        self.axApprovalBridge = AntigravityAXApprovalBridge(store: self)
        if localNotificationManager != nil {
            self.localNotificationManager.onNotificationActivated = { [weak self] workspaceId, cwd, sessionId, requestId in
                self?.handleLocalNotificationActivated(
                    workspaceId: workspaceId,
                    cwd: cwd,
                    sessionId: sessionId,
                    requestId: requestId
                )
            }
        }
    }

    deinit {
        backgroundPrehydrationTask?.cancel()
        if let frontmostAppObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(frontmostAppObserver)
        }
    }

    private static func readBool(from defaults: UserDefaults, forKey key: String, defaultValue: Bool) -> Bool {
        defaults.object(forKey: key) == nil ? defaultValue : defaults.bool(forKey: key)
    }

    private static func readRawEnum<T: RawRepresentable>(
        from defaults: UserDefaults,
        forKey key: String,
        defaultValue: T
    ) -> T where T.RawValue == String {
        defaults.string(forKey: key).flatMap(T.init(rawValue:)) ?? defaultValue
    }

    private static func readIntEnum<T: RawRepresentable>(
        from defaults: UserDefaults,
        forKey key: String,
        defaultValue: T
    ) -> T where T.RawValue == Int {
        guard defaults.object(forKey: key) != nil else { return defaultValue }
        return T(rawValue: defaults.integer(forKey: key)) ?? defaultValue
    }

    // MARK: - Connection lifecycle

    public func start() {
        guard !isRunning else { return }
        isRunning = true
        localNotificationManager.onNotificationActivated = { [weak self] workspaceId, cwd, sessionId, requestId in
            self?.handleLocalNotificationActivated(
                workspaceId: workspaceId,
                cwd: cwd,
                sessionId: sessionId,
                requestId: requestId
            )
        }
        localNotificationManager.start()
        sceneMonitor.onPresenceSignalChanged = { [weak self] _ in
            self?.pushClientFocusState()
        }
        if frontmostAppObserver == nil {
            frontmostAppObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.pushClientFocusState()
                    self?.evaluateWaitingUserAutoExpand()
                }
            }
        }
        hostPresenceMonitor.onChange = { [weak self] state, immediate in
            self?.updateHostPresence(
                isSleeping: state.isSleeping,
                isScreenLocked: state.isScreenLocked,
                isLowPowerMode: state.isLowPowerMode,
                isOnBattery: state.isOnBattery,
                force: immediate
            )
        }
        hostPresenceMonitor.start()
        client.start(
            onMessage: { [weak self] message in
                Task { @MainActor [weak self] in
                    self?.handle(message)
                }
            },
            onStatusChange: { [weak self] connected in
                Task { @MainActor [weak self] in
                    self?.handleConnectionStatusChanged(connected)
                }
            }
        )
        startPresenceTimer()
        syncAxApprovalBridgePolling()
        if !Self.isRunningUnderXCTest {
            refreshDaemonLifecycle()
            scheduleColdStartDaemonAutoStart()
        }
    }

    internal func handleConnectionStatusChanged(_ connected: Bool) {
        isConnected = connected
        if connected {
            autoStartDaemonTask?.cancel()
            autoStartDaemonTask = nil
            pushClientFocusState(force: true)
            pushWorkspaceDisplayConfig(force: true)
            pushRuntimeGuardrailConfig(force: true)
            pushHostPresenceUpdate(force: true)
            hasSyncedFocusFilterOnSnapshot = false
            lastSentFocusFilterSignature = nil
            syncFocusFilterToDaemon()
            refreshLlmConfig()
            refreshLlmUsageAudit()
            refreshRemoteNotifyConfig()
        } else {
            backgroundPrehydrationTask?.cancel()
            backgroundPrehydrationTask = nil
            notchState = nil
            pendingFlightPeerConflict = nil
            inFlightAssetIds.removeAll()
            inFlightAssetActions.removeAll()
            optimisticRemovedAssets.removeAll()
            clearInFlightAssetReviews()
            clearInFlightLegacyAuditActions()
            distillScanTimeoutTask?.cancel()
            distillScanTimeoutTask = nil
            isDistillScanning = false
            distillScanIncludedAi = false
            hasMoreAiDistillPendingAfterLastRun = false
            distilledObservability = nil
            inFlightDisableAssetIds.removeAll()
            clearInFlightSkillEvolutionActions()
            clearInFlightPromoteGlobalActions()
            clearInFlightDemoteProjectActions()
            isRefreshingRetrospectiveProjects = false
            inFlightRetrospectiveItemIds.removeAll()
            clearInFlightSources()
            clearInFlightLlmRequests()
            clearInFlightAutoCompactAuditRequests()
            clearInFlightCacheKeepaliveAuditRequests()
            clearInFlightCacheKeepaliveSidecarRequests()
            clearInFlightNotifyRequests()
            clearInFlightCheckpointRequests()
            clearInFlightHeadlessControlRequests()
            clearInFlightImmuneFeedbackRequests()
            clearInFlightFlightRollbackRequests()
            handleBtwOnDisconnect()
            resetCompletionPeekTracking()
            resetRedAlertSoundTracking()
            resetPendingSteeringTracking()
            lastSentFocusSignature = nil
            lastSentFocusAt = nil
            lastSentWorkspaceDisplayConfigSignature = nil
            lastSentRuntimeGuardrailConfigSignature = nil
            lastSentHostPresence = nil
            lastSentFocusFilterSignature = nil
            hasSyncedFocusFilterOnSnapshot = false
            clearDaemonPendingInteractionsOnDisconnect()
        }
        syncAxApprovalBridgePolling()
    }

    public func stop() {
        guard isRunning else { return }
        isRunning = false
        presenceTimerTask?.cancel()
        presenceTimerTask = nil
        if !activeInlineInputIds.isEmpty {
            activeInlineInputIds.removeAll()
        }
        if !activeReadingOverlayIds.isEmpty {
            activeReadingOverlayIds.removeAll()
        }
        foregroundSuppressedNativeAxIds.removeAll()
        if let frontmostAppObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(frontmostAppObserver)
            self.frontmostAppObserver = nil
        }
        hostPresenceMonitor.stop()
        hostPresenceMonitor.onChange = nil
        lastSentFocusSignature = nil
            lastSentFocusAt = nil
        lastSentWorkspaceDisplayConfigSignature = nil
        lastSentRuntimeGuardrailConfigSignature = nil
        lastSentHostPresence = nil
        lastSentFocusFilterSignature = nil
        hasSyncedFocusFilterOnSnapshot = false
        client.stop()
        isConnected = false
        notchState = nil
        inFlightAssetIds.removeAll()
        inFlightAssetActions.removeAll()
        optimisticRemovedAssets.removeAll()
        clearInFlightAssetReviews()
        clearInFlightLegacyAuditActions()
        clearInFlightSources()
        clearInFlightLlmRequests()
        clearInFlightAutoCompactAuditRequests()
        clearInFlightCacheKeepaliveAuditRequests()
        clearInFlightCacheKeepaliveSidecarRequests()
        clearInFlightNotifyRequests()
        clearInFlightWorktreeRequests()
        clearInFlightCheckpointRequests()
        clearInFlightHeadlessControlRequests()
        clearInFlightImmuneFeedbackRequests()
        clearInFlightFlightRollbackRequests()
        handleBtwOnDisconnect()
        backgroundPrehydrationTask?.cancel()
        backgroundPrehydrationTask = nil
        pendingFlightPeerConflict = nil
        resetCompletionPeekTracking()
        resetRedAlertSoundTracking()
        resetPendingSteeringTracking()
        dismissCompletionPeek()
        clearDaemonPendingInteractionsOnDisconnect()
        syncAxApprovalBridgePolling()
        daemonProbeTask?.cancel()
        daemonProbeTask = nil
        autoStartDaemonTask?.cancel()
        autoStartDaemonTask = nil
    }

    /// Re-requests a full snapshot from the daemon (cheap reconciliation path).
    public func refreshSnapshot() {
        client.send(.getSnapshot)
        if !Self.isRunningUnderXCTest {
            refreshDaemonLifecycle()
        }
    }

    internal static let systemWakeDebounceSeconds: TimeInterval = 2.0
    @ObservationIgnored private var lastSystemWakeHandledAt: TimeInterval?

    /// Immediately recovers the daemon socket and prunes expired interactions on system/screen wake.
    public func handleSystemWake(
        force: Bool = false,
        nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) {
        if !force,
           let last = lastSystemWakeHandledAt,
           nowUptime >= last,
           nowUptime - last < Self.systemWakeDebounceSeconds {
            return
        }
        lastSystemWakeHandledAt = nowUptime
        AppTraceRecorder.shared.record("system_wake_reconnect")
        client.reconnectOrPing()
        pruneExpiredInteractions()
        syncAxApprovalBridgePolling()
    }

    /// Releases heavy Settings-only audit/inventory payloads when the Settings window is torn down.
    /// Preserves active sessions/workspaces, `approvalAudit` (used by approval cards & Diff review),
    /// and summary models directly observed by `StatusBarPopoverView`.
    public func releaseColdSettingsPayloads() {
        rejectedAssetCandidates = []
        managedArtifacts = nil
        llmUsageAudit = nil
        hygieneSessionAudit = nil
        autoCompactAudit = nil
        cacheKeepaliveAudit = nil
        localHooksSnapshot = nil
    }

    // MARK: - UI intents

    public func toggleExpanded() {
        if !isExpanded {
            let hasAliveInteractions = pendingInteractions.contains { !$0.isExpired() }
            if hasAliveInteractions && !isPinned {
                autoExpandedForInteraction = true
            }
        }
        setExpanded(!isExpanded)
    }

    public func setExpanded(_ expanded: Bool) {
        setExpanded(expanded, autoFocusActiveWorkspace: true)
    }

    /// 悬停展开时若已有待处理交互且未钉住，标记为交互自动展开，方便用户处理完审批后一步顺滑收起。
    public func setExpandedFromHover() {
        if !isExpanded {
            let hasAliveInteractions = pendingInteractions.contains { !$0.isExpired() }
            if hasAliveInteractions && !isPinned {
                autoExpandedForInteraction = true
            }
        }
        setExpanded(true)
    }

    private func setExpanded(_ expanded: Bool, autoFocusActiveWorkspace: Bool) {
        guard isExpanded != expanded else { return }
        isExpanded = expanded
        // 展开后卡片里本来就能看到告警，冒泡胶囊立即收回，不和抽屉重复刷屏。
        if expanded {
            pruneExpiredInteractions()
            restoreWorkspaceAfterInteractionsIfNeeded()
            if autoFocusActiveWorkspace {
                autoFocusActiveWorkspaceOnExpandIfNeeded()
            }
            dismissTransientAlertBanner()
            dismissCompletionPeek()
        } else {
            if !activeInlineInputIds.isEmpty {
                activeInlineInputIds.removeAll()
            }
            if !activeReadingOverlayIds.isEmpty {
                activeReadingOverlayIds.removeAll()
            }
            lastAutoExpandAt = nil
            autoExpandedForInteraction = false
            autoExpandedForWaitingUser = false
            expandedHeightShrinkHoldHeight = nil
            // 收起回刘海：还有没处理的交互请求，就把那枚常驻冒泡重新滴出来。
            syncInteractionBanner()
        }
        onExpandedIntentChanged?()
    }

    /// 计算当前波次 AI 解读内容的稳定签名，用于「关闭此条解读」后防复现，同时在用户主动重新解读出新内容时自动放行。
    public nonisolated static func aiNarrativeSignature(for wave: WorkWave) -> String {
        "\(wave.summary)|\(wave.decisionNote ?? "")"
    }

    public func isAiNarrativeDismissed(for wave: WorkWave) -> Bool {
        guard let dismissed = dismissedAiNarrativeSignatures[wave.id] else { return false }
        return dismissed == Self.aiNarrativeSignature(for: wave)
    }

    public func dismissAiNarrative(for wave: WorkWave) {
        if dismissedAiNarrativeSignatures.count > 120 {
            dismissedAiNarrativeSignatures.removeAll(keepingCapacity: true)
        }
        dismissedAiNarrativeSignatures[wave.id] = Self.aiNarrativeSignature(for: wave)
    }

    public func clearDismissedAiNarrative(for waveId: String) {
        dismissedAiNarrativeSignatures.removeValue(forKey: waveId)
    }

    // MARK: - 首次展开 3 步气泡引导状态机

    public func triggerOnboardingIfEligible(hasWaveCard: Bool, defaults: UserDefaults? = nil) {
        let targetDefaults = defaults ?? userDefaults
        guard !targetDefaults.bool(forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide),
              isExpanded,
              hasWaveCard,
              activeOnboardingStep == nil else {
            return
        }
        activeOnboardingStep = .mascotNarrate
    }

    public func advanceOnboardingStep(defaults: UserDefaults? = nil) {
        let targetDefaults = defaults ?? userDefaults
        guard let current = activeOnboardingStep else { return }
        if let next = current.next {
            activeOnboardingStep = next
        } else {
            activeOnboardingStep = nil
            targetDefaults.set(true, forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide)
        }
    }

    public func dismissOnboardingGuide(defaults: UserDefaults? = nil) {
        let targetDefaults = defaults ?? userDefaults
        activeOnboardingStep = nil
        targetDefaults.set(true, forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide)
    }

    public func replayOnboardingGuide(defaults: UserDefaults? = nil) {
        let targetDefaults = defaults ?? userDefaults
        targetDefaults.set(false, forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide)
        if drawerMode != .runtime {
            drawerMode = .runtime
        }
        activeOnboardingStep = .mascotNarrate
        lastAutoExpandAt = Date()
        if !isExpanded {
            setExpanded(true)
        }
    }

    private func workspaceHasPendingInteraction(_ workspace: WorkspaceSummary) -> Bool {
        pendingInteractions.contains { !$0.isExpired() && Self.interaction($0, belongsTo: workspace) }
    }

    /// 收起态 → 展开态瞬间：若当前停留工作区处于闲置无事态，
    /// 按「待确认 > 红色异常 > 正在运行」优先级自动切焦到第一个需要关注的工作区。
    private func autoFocusActiveWorkspaceOnExpandIfNeeded() {
        let visibleWorkspaces = displayWorkspaces
        guard !visibleWorkspaces.isEmpty else { return }
        if let current = selectedWorkspace {
            let currentRunning = current.isBusy && current.waves.contains(where: \.isRunning)
            if currentRunning
                || current.hasWaitingUser
                || workspaceHasPendingInteraction(current)
                || current.hasVisibleRedAlert {
                return
            }
        }

        let target = visibleWorkspaces.first { workspaceHasPendingInteraction($0) || $0.hasWaitingUser }
            ?? visibleWorkspaces.first { $0.hasVisibleRedAlert }
            ?? visibleWorkspaces.first { $0.isBusy && $0.waves.contains(where: \.isRunning) }

        if let target, target.id != selectedWorkspaceId {
            applyWorkspaceSelection(target)
        }
    }

    public func notifyWindowPreferencesChanged() {
        onWindowPreferencesChanged?()
    }

    /// 当前界面聚焦的未过期交互请求（优先 `focusedInteractionRequestId`，其次当前工作区首条，最后队列首条）。
    public var currentFocusedInteraction: InteractionRequest? {
        let alive = pendingInteractions.filter { !$0.isExpired() }
        guard !alive.isEmpty else { return nil }
        if let focusedId = focusedInteractionRequestId,
           let matched = alive.first(where: { $0.requestId == focusedId }) {
            return matched
        }
        if let workspace = selectedWorkspace,
           let workspaceMatch = alive.first(where: { Self.interaction($0, belongsTo: workspace) }) {
            return workspaceMatch
        }
        return alive.first
    }

    /// 处理全局快捷键动作：通过 `CardShortcutDispatcher` 执行二段式防误批分发。
    @MainActor
    public func handleHotKeyAction(_ action: VigilHotKeyAction) {
        pruneExpiredInteractions()
        let focused = currentFocusedInteraction
        let decision = CardShortcutDispatcher.decide(
            action: action,
            isExpanded: isExpanded,
            hasPendingInteraction: focused != nil
        )
        AppTraceRecorder.shared.record(
            "hotkey_action",
            data: [
                "action": action.rawValue,
                "decision": String(describing: decision),
                "isExpanded": isExpanded ? "true" : "false",
            ]
        )

        switch decision {
        case .togglePanel:
            toggleExpanded()

        case .expandAndFocus:
            guard let target = focused else { return }
            focusedInteractionRequestId = target.requestId
            if let workspace = workspaces.first(where: { Self.interaction(target, belongsTo: $0) }) {
                focusWorkspaceForInteraction(workspace.id)
            }
            if drawerMode != .runtime {
                drawerMode = .runtime
            }
            dismissTransientAlertBanner()
            lastAutoExpandAt = Date()
            if !isExpanded {
                setExpanded(true, autoFocusActiveWorkspace: false)
            }

        case .executeApprove:
            guard let target = focused else { return }
            focusedInteractionRequestId = target.requestId
            guard target.kind == .permission else {
                if let workspace = workspaces.first(where: { Self.interaction(target, belongsTo: $0) }) {
                    focusWorkspaceForInteraction(workspace.id)
                }
                return
            }
            if target.resolvedPipeline.mode == .openHostOnly {
                if target.requestId.hasPrefix(Self.nativeAxRequestPrefix) {
                    respondToNativeAxInteraction(requestId: target.requestId, choice: .openPanel)
                }
                return
            }
            if target.requestId.hasPrefix(Self.nativeAxRequestPrefix) {
                respondToNativeAxInteraction(requestId: target.requestId, choice: .allowOnce)
            } else {
                respondToInteraction(InteractionResponse(requestId: target.requestId, action: .allow))
            }

        case .executeDeny:
            guard let target = focused else { return }
            focusedInteractionRequestId = target.requestId
            guard target.kind == .permission else {
                if let workspace = workspaces.first(where: { Self.interaction(target, belongsTo: $0) }) {
                    focusWorkspaceForInteraction(workspace.id)
                }
                return
            }
            if target.resolvedPipeline.mode == .openHostOnly {
                return
            }
            if target.requestId.hasPrefix(Self.nativeAxRequestPrefix) {
                respondToNativeAxInteraction(requestId: target.requestId, choice: .deny)
            } else {
                respondToInteraction(InteractionResponse(requestId: target.requestId, action: .deny))
            }

        case .jumpToHost:
            jumpToHostFromHotKey(focusedInteraction: focused)

        case .noop:
            break
        }
    }

    private func jumpToHostFromHotKey(focusedInteraction: InteractionRequest?) {
        if let target = focusedInteraction {
            let candidateIds = target.sessionId.isEmpty ? [] : [target.sessionId]
            activateSessionPanel(
                sessionIds: candidateIds,
                projectName: target.displayProjectName,
                cwd: target.cwd,
                agentType: target.agentType,
                terminal: target.terminal
            )
            return
        }

        if let workspace = selectedWorkspace {
            let targetWave = workspace.waves.first(where: \.isRunning)
                ?? workspace.waves.max(by: { ($0.endedAt ?? $0.startedAt) < ($1.endedAt ?? $1.startedAt) })
            if let targetWave {
                activateWavePanel(targetWave, workspace: workspace)
                return
            }

            let relatedSessions = sessions.filter { session in
                if !workspace.primarySessionId.isEmpty && session.sessionId == workspace.primarySessionId {
                    return true
                }
                return !workspace.cwd.isEmpty && session.cwd == workspace.cwd
            }
            let bestSession = relatedSessions.first(where: { $0.liveState.isBusy })
                ?? relatedSessions.max(by: { $0.lastActivityAt < $1.lastActivityAt })
            let candidateIds = [bestSession?.sessionId, workspace.primarySessionId]
                .compactMap { $0 }
                .filter { !$0.isEmpty }
            activateSessionPanel(
                sessionIds: candidateIds,
                projectName: workspace.projectName,
                cwd: workspace.cwd,
                agentType: bestSession?.agentType ?? workspace.agentTypes.first ?? "antigravity",
                terminal: bestSession?.terminal
            )
            return
        }

        if let session = selectedSession ?? sessions.first {
            activateSessionPanel(
                sessionIds: [session.sessionId],
                projectName: session.projectName,
                cwd: session.cwd,
                agentType: session.agentType,
                terminal: session.terminal
            )
        }
    }

    public func setDoNotDisturbEnabled(_ enabled: Bool) {
        guard isDoNotDisturbEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_do_not_disturb", "enabled": enabled ? "true" : "false"]
        )
        isDoNotDisturbEnabled = enabled
        onDoNotDisturbChanged?(enabled)
        if enabled {
            if isExpanded && !hasMandatoryPendingInteraction {
                setExpanded(false)
            }
            if completionPeek?.kind != .actionReceipt {
                dismissCompletionPeek()
            }
        }
    }

    public func toggleDoNotDisturb() {
        setDoNotDisturbEnabled(!isDoNotDisturbEnabled)
    }

    private func playSoundIfAllowed(_ event: VigilSoundEvent) {
        if isDoNotDisturbEnabled && event != .approval {
            return
        }
        if Self.isRunningUnderXCTest && soundManager.playSink == nil {
            return
        }
        soundManager.play(event)
    }

    public func setScreenPlacementMode(_ mode: ScreenPlacementMode) {
        guard screenPlacementMode != mode else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_screen_placement", "mode": mode.rawValue]
        )
        screenPlacementMode = mode
        userDefaults.set(mode.rawValue, forKey: VigilPreferenceKeys.screenPlacement)
        onScreenPlacementChanged?()
    }

    public func setWindowFormFactor(_ mode: WindowFormFactor) {
        guard windowFormFactor != mode else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_window_form_factor", "mode": mode.rawValue]
        )
        windowFormFactor = mode
        userDefaults.set(mode.rawValue, forKey: VigilPreferenceKeys.windowFormFactor)
        onWindowFormFactorChanged?(mode)
        onWindowPreferencesChanged?()
    }

    public func setFloatingWindowAlwaysOnTop(_ enabled: Bool) {
        guard floatingWindowAlwaysOnTop != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_floating_window_always_on_top", "enabled": enabled ? "true" : "false"]
        )
        floatingWindowAlwaysOnTop = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.floatingWindowAlwaysOnTop)
        onWindowPreferencesChanged?()
    }

    public func setFloatingBarExpandGesture(_ gesture: FloatingBarExpandGesture) {
        guard floatingBarExpandGesture != gesture else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_floating_bar_expand_gesture", "gesture": gesture.rawValue]
        )
        floatingBarExpandGesture = gesture
        userDefaults.set(gesture.rawValue, forKey: VigilPreferenceKeys.floatingBarExpandGesture)
        onWindowPreferencesChanged?()
    }

    public func setFloatingWindowAutoShadeOnClickOutside(_ enabled: Bool) {
        guard floatingWindowAutoShadeOnClickOutside != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_floating_window_auto_shade_on_click_outside", "enabled": enabled ? "true" : "false"]
        )
        floatingWindowAutoShadeOnClickOutside = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.floatingWindowAutoShadeOnClickOutside)
        onWindowPreferencesChanged?()
    }

    public func setFloatingWindowMagneticSnapEnabled(_ enabled: Bool) {
        guard floatingWindowMagneticSnapEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_floating_window_magnetic_snap_enabled", "enabled": enabled ? "true" : "false"]
        )
        floatingWindowMagneticSnapEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.floatingWindowMagneticSnapEnabled)
        onWindowPreferencesChanged?()
    }

    public func requestResetFloatingWindowPosition() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "reset_floating_window_position"]
        )
        onResetFloatingWindowPositionRequested?()
    }

    public func setHoverToExpandEnabled(_ enabled: Bool) {
        guard hoverToExpandEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_hover_to_expand", "enabled": enabled ? "true" : "false"]
        )
        hoverToExpandEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.hoverToExpandEnabled)
    }

    public func setHoverExpandDelayPreset(_ preset: HoverDelayPreset) {
        guard hoverExpandDelayPreset != preset else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_hover_expand_delay", "preset": preset.rawValue]
        )
        hoverExpandDelayPreset = preset
        userDefaults.set(preset.rawValue, forKey: VigilPreferenceKeys.hoverExpandDelayPreset)
    }

    public func togglePinned() {
        setPinned(!isPinned)
    }

    public func setPinned(_ pinned: Bool, showFeedbackToast: Bool = true) {
        guard isPinned != pinned else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_pinned", "pinned": pinned ? "true" : "false"]
        )
        isPinned = pinned
        userDefaults.set(pinned, forKey: VigilPreferenceKeys.isPinned)
        if pinned {
            autoExpandedForInteraction = false
            autoExpandedForWaitingUser = false
            if !isExpanded {
                setExpanded(true)
            }
        }
        if showFeedbackToast {
            showToast(pinned ? "已钉住常驻（移开鼠标不收起）" : "已取消钉住")
        }
    }

    public func setAutoExpandOnApproval(_ enabled: Bool) {
        guard autoExpandOnApproval != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_auto_expand_on_approval", "enabled": enabled ? "true" : "false"]
        )
        autoExpandOnApproval = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.autoExpandOnApproval)
    }

    public func setCompletionPeekEnabled(_ enabled: Bool) {
        guard completionPeekEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_completion_peek_enabled", "enabled": enabled ? "true" : "false"]
        )
        completionPeekEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.completionPeekEnabled)
        if !enabled && completionPeek?.kind != .actionReceipt {
            dismissCompletionPeek()
        }
    }

    public func setCompletionPeekDurationPreset(_ preset: PeekDurationPreset) {
        guard completionPeekDurationPreset != preset else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_completion_peek_duration", "preset": preset.rawValue]
        )
        completionPeekDurationPreset = preset
        userDefaults.set(preset.rawValue, forKey: VigilPreferenceKeys.completionPeekDurationPreset)
    }

    public func setHygieneOverloadPeekEnabled(_ enabled: Bool) {
        guard hygieneOverloadPeekEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_hygiene_overload_peek_enabled", "enabled": enabled ? "true" : "false"]
        )
        hygieneOverloadPeekEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.hygieneOverloadPeekEnabled)
        if !enabled, let current = completionPeek, current.isPersistentRollover {
            completionPeek = current.withoutHygieneAttachment()
        }
    }

    public func triggerCompletionPeekPreview() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "preview_completion_peek"]
        )
        if isExpanded && !isPinned {
            setExpanded(false)
        }
        let workspace = selectedWorkspace
        let agentType = workspace?.agentTypes.compactMap(nonEmptyTrimmed).first ?? "pi"
        let previewSession = workspace.flatMap { ws in
            rawSessions.first(where: { $0.sessionId == ws.primarySessionId })
                ?? rawSessions.first(where: { !ws.cwd.isEmpty && $0.cwd == ws.cwd })
        }
        let previewState = CompletionPeekState(
            id: "preview:\(UUID().uuidString)",
            workspaceId: workspace?.id ?? "",
            externalTaskId: nil,
            agentType: agentType,
            title: workspace?.projectName ?? "Vigil 演练",
            subtitle: "改 3 文件 +84 -19 · 校验通过",
            completedCount: 1,
            remainingBusyCount: currentRemainingBusyCount,
            tone: .success,
            followUpPrompt: nil,
            hasCodeChanges: true,
            cwd: workspace?.cwd ?? "",
            sessionId: workspace?.primarySessionId ?? previewSession?.sessionId ?? "",
            projectName: workspace?.projectName ?? "Vigil 演练",
            terminal: previewSession?.terminal
        )
        presentCompletionPeek(previewState)
    }

    public func setAlertBannerEnabled(_ enabled: Bool) {
        guard alertBannerEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_alert_banner_enabled", "enabled": enabled ? "true" : "false"]
        )
        alertBannerEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.alertBannerEnabled)
        if !enabled && transientAlertBanner?.isInteraction != true {
            dismissTransientAlertBanner()
        }
    }

    public func setAlertBannerDurationPreset(_ preset: AlertDurationPreset) {
        guard alertBannerDurationPreset != preset else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_alert_banner_duration", "preset": preset.rawValue]
        )
        alertBannerDurationPreset = preset
        userDefaults.set(preset.rawValue, forKey: VigilPreferenceKeys.alertBannerDurationPreset)
    }

    /// 当前是否有组件正在展示原生模态文件选择器（如 `NSOpenPanel`），避免期间面板失焦自动收起。
    public private(set) var isPresentingModalPicker: Bool = false

    public func setModalPickerPresenting(_ presenting: Bool) {
        isPresentingModalPicker = presenting
    }

    public func setInlineInputActive(id: String, active: Bool) {
        if active {
            activeInlineInputIds.insert(id)
        } else {
            activeInlineInputIds.remove(id)
        }
    }

    public func setReadingOverlayActive(_ active: Bool, id: String) {
        if active {
            activeReadingOverlayIds.insert(id)
        } else {
            activeReadingOverlayIds.remove(id)
        }
    }

    public func isWaveAcknowledged(_ waveId: String) -> Bool {
        acknowledgedWaveIds.contains(waveId)
    }

    public func setAllowBackgroundTabSwitchApproval(_ enabled: Bool) {
        guard allowBackgroundTabSwitchApproval != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_allow_background_tab_switch_approval", "enabled": enabled ? "true" : "false"]
        )
        allowBackgroundTabSwitchApproval = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.allowBackgroundTabSwitchApproval)
        axApprovalBridge?.triggerImmediateScan()
    }

    public func setRestorePanelAfterBackgroundApproval(_ enabled: Bool) {
        guard restorePanelAfterBackgroundApproval != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_restore_panel_after_background_approval", "enabled": enabled ? "true" : "false"]
        )
        restorePanelAfterBackgroundApproval = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.restorePanelAfterBackgroundApproval)
    }

    public func toggleAutoRetryEnabled() {
        setAutoRetryEnabled(!autoRetryEnabled)
    }

    public func setAutoRetryEnabled(_ enabled: Bool, showFeedbackToast: Bool = true) {
        guard autoRetryEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_auto_retry", "enabled": enabled ? "true" : "false"]
        )
        autoRetryEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.autoRetryEnabled)
        syncAxApprovalBridgePolling()
        if showFeedbackToast {
            showToast(enabled ? "已开启网络中断自动重试" : "已关闭网络中断自动重试")
        }
    }

    public func setAutoRetryLimitPreset(_ preset: AutoRetryLimitPreset) {
        guard autoRetryLimitPreset != preset else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_auto_retry_limit", "limit": "\(preset.rawValue)"]
        )
        autoRetryLimitPreset = preset
        userDefaults.set(preset.rawValue, forKey: VigilPreferenceKeys.autoRetryLimitPreset)
    }

    public func recordAutoRetryTriggered(
        sessionId: String?,
        projectName: String,
        attempt: Int,
        maxAttempts: Int,
        path: AutoRetryExecutionPath,
        now: Date = Date()
    ) {
        autoRetryAudit.recordTriggered(
            sessionId: sessionId,
            projectName: projectName,
            attempt: attempt,
            maxAttempts: maxAttempts,
            path: path,
            now: now
        )
        Self.persistAutoRetryAuditSnapshot(autoRetryAudit, to: userDefaults)
    }

    public func recordAutoRetryRecovered(
        sessionId: String?,
        projectName: String,
        attempts: Int,
        now: Date = Date()
    ) {
        autoRetryAudit.recordRecovered(
            sessionId: sessionId,
            projectName: projectName,
            attempts: attempts,
            now: now
        )
        Self.persistAutoRetryAuditSnapshot(autoRetryAudit, to: userDefaults)
    }

    public func recordAutoRetryExhausted(
        sessionId: String?,
        projectName: String,
        attempts: Int,
        maxAttempts: Int,
        path: AutoRetryExecutionPath,
        now: Date = Date()
    ) {
        autoRetryAudit.recordExhausted(
            sessionId: sessionId,
            projectName: projectName,
            attempts: attempts,
            maxAttempts: maxAttempts,
            path: path,
            now: now
        )
        Self.persistAutoRetryAuditSnapshot(autoRetryAudit, to: userDefaults)
    }

    public func clearAutoRetryAudit() {
        autoRetryAudit = AutoRetryAuditSnapshot()
        userDefaults.set(true, forKey: VigilPreferenceKeys.autoRetryAuditBootstrappedFromTrace)
        Self.persistAutoRetryAuditSnapshot(autoRetryAudit, to: userDefaults)
        showToast("已清空自动重试审计记录")
    }

    private static func readAutoRetryAuditSnapshot(from defaults: UserDefaults) -> AutoRetryAuditSnapshot {
        guard let data = defaults.data(forKey: VigilPreferenceKeys.autoRetryAuditSnapshot),
              let decoded = try? JSONDecoder().decode(AutoRetryAuditSnapshot.self, from: data)
        else {
            return AutoRetryAuditSnapshot()
        }
        return decoded
    }

    private static func persistAutoRetryAuditSnapshot(
        _ snapshot: AutoRetryAuditSnapshot,
        to defaults: UserDefaults
    ) {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        defaults.set(data, forKey: VigilPreferenceKeys.autoRetryAuditSnapshot)
    }

    private static func bootstrapAutoRetryAuditFromTraceLogs(
        defaultMaxAttempts: Int
    ) -> AutoRetryAuditSnapshot {
        let logDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Vigil", isDirectory: true)
        let candidateURLs = [
            logDir.appendingPathComponent("app-trace.1.jsonl", isDirectory: false),
            logDir.appendingPathComponent("app-trace.jsonl", isDirectory: false),
        ]
        var chunks: [String] = []
        for url in candidateURLs {
            guard let text = try? String(contentsOf: url, encoding: .utf8), !text.isEmpty else {
                continue
            }
            chunks.append(text)
        }
        guard !chunks.isEmpty else {
            return AutoRetryAuditSnapshot()
        }
        return AutoRetryAuditSnapshot.parseFromTraceJSONLines(
            chunks.joined(separator: "\n"),
            defaultMaxAttempts: defaultMaxAttempts
        )
    }

    public func setForegroundDeferralMode(_ mode: ForegroundDeferralMode) {
        guard foregroundDeferralMode != mode else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_foreground_deferral_mode", "mode": mode.rawValue]
        )
        foregroundDeferralMode = mode
        userDefaults.set(mode.rawValue, forKey: VigilPreferenceKeys.foregroundDeferralMode)
        pushClientFocusState()
        evaluateWaitingUserAutoExpand()
        axApprovalBridge?.triggerImmediateScan()
    }

    public func setCompletedTabRetentionPreset(_ preset: CompletedTabRetentionPreset) {
        guard completedTabRetentionPreset != preset else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_completed_tab_retention", "minutes": "\(preset.rawValue)"]
        )
        completedTabRetentionPreset = preset
        userDefaults.set(preset.rawValue, forKey: VigilPreferenceKeys.completedTabRetentionMinutes)
        pushWorkspaceDisplayConfig()
    }

    public func setMaxWorkspaceTabsPreset(_ preset: MaxWorkspaceTabsPreset) {
        guard maxWorkspaceTabsPreset != preset else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_max_workspace_tabs", "max": "\(preset.rawValue)"]
        )
        maxWorkspaceTabsPreset = preset
        userDefaults.set(preset.rawValue, forKey: VigilPreferenceKeys.maxWorkspaceTabs)
        pushWorkspaceDisplayConfig()
    }

    public func setRuntimeGuardrailHintsEnabled(_ enabled: Bool) {
        guard runtimeGuardrailHintsEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_runtime_guardrail_hints", "enabled": enabled ? "true" : "false"]
        )
        runtimeGuardrailHintsEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.runtimeGuardrailHintsEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setDangerousCommandGuardEnabled(_ enabled: Bool) {
        guard dangerousCommandGuardEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_dangerous_command_guard", "enabled": enabled ? "true" : "false"]
        )
        dangerousCommandGuardEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.dangerousCommandGuardEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setTrustedProjects(_ paths: [String]) {
        let normalized = Self.normalizeGuardProjectPaths(paths)
        guard trustedProjects != normalized else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_trusted_projects", "count": "\(normalized.count)"]
        )
        trustedProjects = normalized
        userDefaults.set(normalized, forKey: VigilPreferenceKeys.trustedProjects)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func addTrustedProject(_ path: String) {
        setTrustedProjects(trustedProjects + [path])
    }

    public func setDangerousCommandExcludeProjects(_ paths: [String]) {
        let normalized = Self.normalizeGuardProjectPaths(paths)
        guard dangerousCommandExcludeProjects != normalized else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_dangerous_command_exclude_projects", "count": "\(normalized.count)"]
        )
        dangerousCommandExcludeProjects = normalized
        userDefaults.set(normalized, forKey: VigilPreferenceKeys.dangerousCommandExcludeProjects)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func addDangerousCommandExcludedProject(_ path: String) {
        setDangerousCommandExcludeProjects(dangerousCommandExcludeProjects + [path])
    }

    public func setGitPushAndReleaseGuardEnabled(_ enabled: Bool) {
        guard gitPushAndReleaseGuardEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_git_push_and_release_guard", "enabled": enabled ? "true" : "false"]
        )
        gitPushAndReleaseGuardEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.gitPushAndReleaseGuardEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setGitPushAndReleaseExcludeProjects(_ paths: [String]) {
        let normalized = Self.normalizeGuardProjectPaths(paths)
        guard gitPushAndReleaseExcludeProjects != normalized else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_git_push_and_release_exclude_projects", "count": "\(normalized.count)"]
        )
        gitPushAndReleaseExcludeProjects = normalized
        userDefaults.set(normalized, forKey: VigilPreferenceKeys.gitPushAndReleaseExcludeProjects)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func addGitPushAndReleaseExcludedProject(_ path: String) {
        setGitPushAndReleaseExcludeProjects(gitPushAndReleaseExcludeProjects + [path])
    }

    public func setHeadlessGitGuardEnabled(_ enabled: Bool) {
        guard headlessGitGuardEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_headless_git_guard", "enabled": enabled ? "true" : "false"]
        )
        headlessGitGuardEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.headlessGitGuardEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setAgyIslandQuestionReplyEnabled(_ enabled: Bool) {
        guard agyIslandQuestionReplyEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_agy_island_question_reply", "enabled": enabled ? "true" : "false"]
        )
        agyIslandQuestionReplyEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.agyIslandQuestionReplyEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setPreventInteractiveHangEnabled(_ enabled: Bool) {
        guard preventInteractiveHangEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_prevent_interactive_hang", "enabled": enabled ? "true" : "false"]
        )
        preventInteractiveHangEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.preventInteractiveHangEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setPreventRunawayCommandEnabled(_ enabled: Bool) {
        guard preventRunawayCommandEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_prevent_runaway_command", "enabled": enabled ? "true" : "false"]
        )
        preventRunawayCommandEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.preventRunawayCommandEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setSecretGuardEnabled(_ enabled: Bool) {
        guard secretGuardEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_secret_guard", "enabled": enabled ? "true" : "false"]
        )
        secretGuardEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.secretGuardEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setColdCacheAlertEnabled(_ enabled: Bool) {
        guard coldCacheAlertEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_cold_cache_alert", "enabled": enabled ? "true" : "false"]
        )
        coldCacheAlertEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.coldCacheAlertEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setCacheKeepaliveEnabled(_ enabled: Bool) {
        guard cacheKeepaliveEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_cache_keepalive", "enabled": enabled ? "true" : "false"]
        )
        cacheKeepaliveEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.cacheKeepaliveEnabled)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setCacheKeepaliveMaxPings(_ maxPings: Int) {
        let clamped = min(max(maxPings, 2), 4)
        guard cacheKeepaliveMaxPings != clamped else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_cache_keepalive_max_pings", "maxPings": "\(clamped)"]
        )
        cacheKeepaliveMaxPings = clamped
        userDefaults.set(clamped, forKey: VigilPreferenceKeys.cacheKeepaliveMaxPings)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func setCacheKeepalivePauseOnBattery(_ enabled: Bool) {
        guard cacheKeepalivePauseOnBattery != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_cache_keepalive_pause_on_battery", "enabled": enabled ? "true" : "false"]
        )
        cacheKeepalivePauseOnBattery = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.cacheKeepalivePauseOnBattery)
        writeGuardConfigFile()
        pushRuntimeGuardrailConfig(force: true)
    }

    public func toggleCacheKeepalivePause(sessionId: String) {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let paused: Bool
        if pausedKeepaliveSessionIds.contains(trimmed) {
            pausedKeepaliveSessionIds.remove(trimmed)
            paused = false
        } else {
            pausedKeepaliveSessionIds.insert(trimmed)
            paused = true
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "toggle_cache_keepalive_session_pause",
                "sessionId": trimmed,
                "paused": paused ? "true" : "false",
            ]
        )
        client.send(.cacheKeepaliveSessionToggle(sessionId: trimmed, paused: paused))
    }

    public func updateHostPresence(
        isSleeping: Bool,
        isScreenLocked: Bool,
        isLowPowerMode: Bool,
        isOnBattery: Bool,
        force: Bool = false
    ) {
        let next = HostPresenceState(
            isSleeping: isSleeping,
            isScreenLocked: isScreenLocked,
            isLowPowerMode: isLowPowerMode,
            isOnBattery: isOnBattery
        )
        hostPresence = next
        pushHostPresenceUpdate(force: force)
    }

    public func pushHostPresenceUpdate(force: Bool = false) {
        guard isConnected else { return }
        let snapshot = hostPresence
        if !force, lastSentHostPresence == snapshot {
            return
        }
        lastSentHostPresence = snapshot
        client.send(
            .hostPresenceUpdate(
                isSleeping: snapshot.isSleeping,
                isScreenLocked: snapshot.isScreenLocked,
                isLowPowerMode: snapshot.isLowPowerMode,
                isOnBattery: snapshot.isOnBattery
            )
        )
    }

    public func setShowSessionTokenUsage(_ enabled: Bool) {
        guard showSessionTokenUsage != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_show_session_token_usage", "enabled": enabled ? "true" : "false"]
        )
        showSessionTokenUsage = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.showSessionTokenUsage)
    }

    public func setContextDisplayMode(_ mode: ContextDisplayMode) {
        guard contextDisplayMode != mode else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_context_display_mode", "mode": mode.rawValue]
        )
        contextDisplayMode = mode
        userDefaults.set(mode.rawValue, forKey: VigilPreferenceKeys.contextDisplayMode)
    }

    public func setOpticalEyeRenderEngine(_ engine: OpticalEyeRenderEngine) {
        guard opticalEyeRenderEngine != engine else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_optical_eye_render_engine", "engine": engine.rawValue]
        )
        opticalEyeRenderEngine = engine
        userDefaults.set(engine.rawValue, forKey: VigilPreferenceKeys.opticalEyeRenderEngine)
    }

    public func setOpticalEyeFallbackArchetype(_ archetype: OpticalEyeFallbackArchetype) {
        guard opticalEyeFallbackArchetype != archetype else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_optical_eye_fallback_archetype", "archetype": archetype.rawValue]
        )
        opticalEyeFallbackArchetype = archetype
        userDefaults.set(archetype.rawValue, forKey: VigilPreferenceKeys.opticalEyeFallbackArchetype)
    }

    public func setOpticalEyesGazeEnabled(_ enabled: Bool) {
        guard opticalEyesGazeEnabled != enabled else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "set_optical_eyes_gaze_enabled", "enabled": enabled ? "true" : "false"]
        )
        opticalEyesGazeEnabled = enabled
        userDefaults.set(enabled, forKey: VigilPreferenceKeys.opticalEyesGazeEnabled)
    }

    public func isWorkspacePinned(_ workspaceId: String) -> Bool {
        pinnedWorkspaceIds.contains(workspaceId)
    }

    public func toggleWorkspacePin(_ workspaceId: String) {
        let normalizedId = workspaceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedId.isEmpty else { return }

        let nextPinned: Bool
        if pinnedWorkspaceIds.contains(normalizedId) {
            pinnedWorkspaceIds.remove(normalizedId)
            nextPinned = false
        } else {
            pinnedWorkspaceIds.insert(normalizedId)
            nextPinned = true
        }

        let sortedIds = pinnedWorkspaceIds.sorted()
        userDefaults.set(sortedIds, forKey: VigilPreferenceKeys.pinnedWorkspaceIds)

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "toggle_workspace_pin",
                "workspaceId": normalizedId,
                "pinned": nextPinned ? "true" : "false",
            ]
        )

        pushWorkspaceDisplayConfig(force: true)

        let workspaceName = workspaces.first(where: { $0.id == normalizedId })?.projectName
            ?? rawWorkspaces.first(where: { $0.id == normalizedId })?.projectName
            ?? normalizedId
        if nextPinned {
            showToast("已固定「\(workspaceName)」，不会被清理或自动隐藏")
        } else {
            showToast("已取消固定「\(workspaceName)」")
        }
    }

    public func isWorkspaceClearable(_ workspace: WorkspaceSummary) -> Bool {
        guard !workspace.isBusy,
              !pinnedWorkspaceIds.contains(workspace.id),
              !workspace.hasLeadingActiveStalledWave,
              !workspace.hasWaitingUser,
              !workspace.waves.contains(where: \.isRunning) else {
            return false
        }
        if pendingInteractions.contains(where: { Self.interaction($0, belongsTo: workspace) }) {
            return false
        }
        return true
    }

    public var clearableCompletedWorkspaceCount: Int {
        displayWorkspaces.filter { isWorkspaceClearable($0) }.count
    }

    public var hasClearableCompletedWorkspaces: Bool {
        clearableCompletedWorkspaceCount > 0
    }

    public func clearCompletedWorkspaces() {
        let clearableIds = Set(
            displayWorkspaces
                .filter { isWorkspaceClearable($0) }
                .map(\.id)
        )
        let clearableCount = clearableIds.count
        guard clearableCount > 0 else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "clear_completed_workspaces", "count": "\(clearableCount)"]
        )
        rawWorkspaces.removeAll { clearableIds.contains($0.id) }
        workspaces.removeAll { clearableIds.contains($0.id) }
        let remainingStabilityKeys = Set(workspaces.map(Self.workspaceStabilityKey(for:)))
        stableWorkspaceOrderKeys.removeAll { !remainingStabilityKeys.contains($0) }

        if let savedWorkspaceId = workspaceIdBeforeInteractionAutoFocus,
           !workspaces.contains(where: { $0.id == savedWorkspaceId }) {
            workspaceIdBeforeInteractionAutoFocus = nil
        }

        let selectedWasRemoved = selectedWorkspaceId.map { currentId in
            !displayWorkspaces.contains(where: { $0.id == currentId })
        } ?? true
        if selectedWasRemoved {
            selectedWorkspaceId = displayWorkspaces.first?.id
            if let nextWorkspace = displayWorkspaces.first {
                syncSelectedSession(with: nextWorkspace)
            } else {
                selectedSessionId = nil
            }
        }

        client.sendClearCompletedWorkspaces()
        showToast("已清理 \(clearableCount) 个已完成任务")
    }

    public func resetPreferencesToDefaults() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "reset_preferences"]
        )
        let previousFormFactor = windowFormFactor
        screenPlacementMode = .followMouse
        windowFormFactor = .notch
        floatingWindowAlwaysOnTop = true
        floatingBarExpandGesture = .doubleClick
        floatingWindowAutoShadeOnClickOutside = false
        floatingWindowMagneticSnapEnabled = true
        isFloatingWindowShaded = false
        hoverToExpandEnabled = true
        hoverExpandDelayPreset = .standard
        isPinned = false
        autoExpandOnApproval = true
        completionPeekEnabled = true
        completionPeekDurationPreset = .standard
        hygieneOverloadPeekEnabled = true
        alertBannerEnabled = true
        alertBannerDurationPreset = .standard
        allowBackgroundTabSwitchApproval = false
        restorePanelAfterBackgroundApproval = true
        autoRetryEnabled = true
        autoRetryLimitPreset = .three
        foregroundDeferralMode = .all
        completedTabRetentionPreset = .twoHours
        maxWorkspaceTabsPreset = .unlimited
        runtimeGuardrailHintsEnabled = false
        dangerousCommandGuardEnabled = false
        gitPushAndReleaseGuardEnabled = false
        headlessGitGuardEnabled = true
        trustedProjects = []
        dangerousCommandExcludeProjects = []
        gitPushAndReleaseExcludeProjects = []
        agyIslandQuestionReplyEnabled = true
        preventInteractiveHangEnabled = true
        preventRunawayCommandEnabled = true
        secretGuardEnabled = true
        coldCacheAlertEnabled = true
        cacheKeepaliveEnabled = true
        cacheKeepaliveMaxPings = 3
        cacheKeepalivePauseOnBattery = true
        showSessionTokenUsage = false
        contextDisplayMode = .ringPercent
        opticalEyeRenderEngine = .scanline
        opticalEyeFallbackArchetype = .prime
        opticalEyesGazeEnabled = true

        userDefaults.set(ScreenPlacementMode.followMouse.rawValue, forKey: VigilPreferenceKeys.screenPlacement)
        userDefaults.set(WindowFormFactor.notch.rawValue, forKey: VigilPreferenceKeys.windowFormFactor)
        userDefaults.set(true, forKey: VigilPreferenceKeys.floatingWindowAlwaysOnTop)
        userDefaults.set(
            FloatingBarExpandGesture.doubleClick.rawValue,
            forKey: VigilPreferenceKeys.floatingBarExpandGesture
        )
        userDefaults.set(false, forKey: VigilPreferenceKeys.floatingWindowAutoShadeOnClickOutside)
        userDefaults.set(true, forKey: VigilPreferenceKeys.floatingWindowMagneticSnapEnabled)
        FloatingWindowGeometry.clearSavedFrames(in: userDefaults)
        userDefaults.set(true, forKey: VigilPreferenceKeys.hoverToExpandEnabled)
        userDefaults.set(HoverDelayPreset.standard.rawValue, forKey: VigilPreferenceKeys.hoverExpandDelayPreset)
        userDefaults.set(false, forKey: VigilPreferenceKeys.isPinned)
        userDefaults.set(true, forKey: VigilPreferenceKeys.autoExpandOnApproval)
        userDefaults.set(true, forKey: VigilPreferenceKeys.completionPeekEnabled)
        userDefaults.set(PeekDurationPreset.standard.rawValue, forKey: VigilPreferenceKeys.completionPeekDurationPreset)
        userDefaults.set(true, forKey: VigilPreferenceKeys.hygieneOverloadPeekEnabled)
        userDefaults.set(true, forKey: VigilPreferenceKeys.alertBannerEnabled)
        userDefaults.set(AlertDurationPreset.standard.rawValue, forKey: VigilPreferenceKeys.alertBannerDurationPreset)
        userDefaults.set(false, forKey: VigilPreferenceKeys.allowBackgroundTabSwitchApproval)
        userDefaults.set(true, forKey: VigilPreferenceKeys.restorePanelAfterBackgroundApproval)
        userDefaults.set(true, forKey: VigilPreferenceKeys.autoRetryEnabled)
        userDefaults.set(AutoRetryLimitPreset.three.rawValue, forKey: VigilPreferenceKeys.autoRetryLimitPreset)
        userDefaults.set(ForegroundDeferralMode.all.rawValue, forKey: VigilPreferenceKeys.foregroundDeferralMode)
        userDefaults.set(
            CompletedTabRetentionPreset.twoHours.rawValue,
            forKey: VigilPreferenceKeys.completedTabRetentionMinutes
        )
        userDefaults.set(
            MaxWorkspaceTabsPreset.unlimited.rawValue,
            forKey: VigilPreferenceKeys.maxWorkspaceTabs
        )
        userDefaults.set(false, forKey: VigilPreferenceKeys.runtimeGuardrailHintsEnabled)
        userDefaults.set(false, forKey: VigilPreferenceKeys.dangerousCommandGuardEnabled)
        userDefaults.set(false, forKey: VigilPreferenceKeys.gitPushAndReleaseGuardEnabled)
        userDefaults.set(true, forKey: VigilPreferenceKeys.headlessGitGuardEnabled)
        userDefaults.set([String](), forKey: VigilPreferenceKeys.trustedProjects)
        userDefaults.set([String](), forKey: VigilPreferenceKeys.dangerousCommandExcludeProjects)
        userDefaults.set([String](), forKey: VigilPreferenceKeys.gitPushAndReleaseExcludeProjects)
        userDefaults.set(true, forKey: VigilPreferenceKeys.agyIslandQuestionReplyEnabled)
        userDefaults.set(true, forKey: VigilPreferenceKeys.preventInteractiveHangEnabled)
        userDefaults.set(true, forKey: VigilPreferenceKeys.preventRunawayCommandEnabled)
        userDefaults.set(true, forKey: VigilPreferenceKeys.secretGuardEnabled)
        userDefaults.set(true, forKey: VigilPreferenceKeys.coldCacheAlertEnabled)
        userDefaults.set(true, forKey: VigilPreferenceKeys.cacheKeepaliveEnabled)
        userDefaults.set(3, forKey: VigilPreferenceKeys.cacheKeepaliveMaxPings)
        userDefaults.set(true, forKey: VigilPreferenceKeys.cacheKeepalivePauseOnBattery)
        userDefaults.set(false, forKey: VigilPreferenceKeys.showSessionTokenUsage)
        userDefaults.set(ContextDisplayMode.ringPercent.rawValue, forKey: VigilPreferenceKeys.contextDisplayMode)
        userDefaults.set(OpticalEyeRenderEngine.scanline.rawValue, forKey: VigilPreferenceKeys.opticalEyeRenderEngine)
        userDefaults.set(OpticalEyeFallbackArchetype.prime.rawValue, forKey: VigilPreferenceKeys.opticalEyeFallbackArchetype)
        userDefaults.set(true, forKey: VigilPreferenceKeys.opticalEyesGazeEnabled)
        userDefaults.set(true, forKey: VigilWindowPreferenceKeys.hideInFullscreen)
        userDefaults.set(true, forKey: VigilWindowPreferenceKeys.menuBarIconAvoidance)
        writeGuardConfigFile()

        pushClientFocusState()
        pushWorkspaceDisplayConfig(force: true)
        pushRuntimeGuardrailConfig(force: true)
        onScreenPlacementChanged?()
        if previousFormFactor != .notch {
            onWindowFormFactorChanged?(.notch)
        }
        notifyWindowPreferencesChanged()
        syncAxApprovalBridgePolling()
    }

    public func selectSession(_ sessionId: String) {
        guard sessions.contains(where: { $0.sessionId == sessionId }) else { return }
        selectedSessionId = sessionId
        // 点击会话时让工作区 Tab 跟着走，避免「Tab 指着 A、内容却是 B」。
        if let owner = workspaces.first(where: { workspaceContains($0, sessionId: sessionId) }),
           isWorkspaceFocused(owner) {
            selectedWorkspaceId = owner.id
        }
    }

    // MARK: - 严格外部无头任务可见性过滤（非 owner 或无本机执行记录均不展示）

    private func waveHasPendingInteraction(_ wave: WorkWave) -> Bool {
        pendingInteractions.contains { req in
            guard !req.isExpired() else { return false }
            let sid = req.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !sid.isEmpty, sid.lowercased() != "unknown" {
                if wave.primarySessionId == sid || wave.workers.contains(where: { $0.sessionId == sid }) {
                    return true
                }
            }
            if let waveTask = wave.externalTask,
               let externalWorkdir = Self.extractExternalWorkdirKey(req.cwd.trimmingCharacters(in: .whitespacesAndNewlines)) {
                return Self.externalTaskContext(
                    waveTask,
                    matchesPathWorkspaceId: externalWorkdir.workspaceId,
                    taskShortId: externalWorkdir.taskShortId
                )
            }
            return false
        }
    }

    /// 判断单个执行波次是否应当展示：本机交互波次始终可见；外部无头托管波次若挂起本机待审批必显，
    /// 否则明确归属他人（`ownership == .others`）的波次即使父工作区已 Pin 也始终隐藏。
    public func isWaveFocused(_ wave: WorkWave, in workspace: WorkspaceSummary? = nil) -> Bool {
        guard wave.isHeadlessOrchestrated, let task = wave.externalTask else {
            return true
        }
        if waveHasPendingInteraction(wave) {
            return true
        }
        let owner = task.ownership ?? workspace?.ownership ?? workspace?.externalTaskRequirement?.ownership
        if owner == .others {
            return false
        }
        if let workspace, pinnedWorkspaceIds.contains(workspace.id) {
            return true
        }
        return owner == .mine
    }

    /// 判断某个外部子单节点是否应当展示：
    /// 0. 明确归属他人（`ownership == .others`）的子单（例如父需求下由同事担任 Owner 的协作子单），
    ///    即使顶级父工作区已 Pin 也默认隐藏（仅在本机存在待审批等聚焦波次时放行）；
    /// 1. 若用户主动固定（Pin）了顶级父工作区，则放宽状态限制：该父需求下除他人子单和已取消子单外，
    ///    本人/未降级标定的所有子节点（含待执行、进行中、待验收、已关单）全部展示；
    /// 2. 未固定时，未知归属的节点隐藏；存在匹配的本机本人波次时直接展示；
    /// 3. 即使历史本地会话已淡出活跃内存，只要子节点自身明确归属本人（`ownership == .mine`）、
    ///    处于已启动/待验收态（`in_progress` / `in_review` 等 `isInProgress` 且未关单），
    ///    且父工作区归属本人，仍保留在父需求子单条中聚合可见。
    public func isIssueNodeFocused(
        _ node: ExternalTaskNode,
        in waves: [WorkWave],
        workspace: WorkspaceSummary? = nil
    ) -> Bool {
        if node.ownership == .others {
            return waves.contains { wave in
                ExternalTaskWaveMatcher.wave(wave, matches: node) && isWaveFocused(wave, in: workspace)
            }
        }
        if let workspace, pinnedWorkspaceIds.contains(workspace.id) {
            if !node.isCancelled {
                return true
            }
            return waves.contains { wave in
                ExternalTaskWaveMatcher.wave(wave, matches: node) && isWaveFocused(wave, in: workspace)
            }
        }
        if node.ownership == .unknown {
            return false
        }
        let hasMatchingMineWave = waves.contains { wave in
            ExternalTaskWaveMatcher.wave(wave, matches: node) && isWaveFocused(wave, in: workspace)
        }
        if hasMatchingMineWave {
            return true
        }
        guard node.ownership == .mine,
              node.depth >= 1,
              node.isInProgress,
              !node.isCompleted,
              let workspace else {
            return false
        }
        return workspace.ownership == .mine
            || workspace.externalTaskRequirement?.ownership == .mine
    }

    /// 判断工作区是否应当展示：非外部无头工作区始终可见；外部任务工作区若已固定、存在本机待审批或有本人运行波次均可见。
    public func isWorkspaceFocused(_ workspace: WorkspaceSummary) -> Bool {
        if !workspace.isExternalTaskWorkspace {
            return true
        }
        if pinnedWorkspaceIds.contains(workspace.id) || workspaceHasPendingInteraction(workspace) {
            return true
        }
        return workspace.waves.contains { isWaveFocused($0, in: workspace) }
    }

    private static func workspaceStabilityKey(for workspace: WorkspaceSummary) -> String {
        if workspace.isExternalTaskWorkspace {
            return workspace.id
        }
        return workspace.projectName.isEmpty ? workspace.cwd : workspace.projectName
    }

    /// 全量去重后的项目工作区列表（与 DrawerHeaderView 同源去重：同名项目只留一个 Tab，外部任务需求按 id 独立保留）。
    public var allDeduplicatedWorkspaces: [WorkspaceSummary] {
        var seen = Set<String>()
        var unique: [WorkspaceSummary] = []
        for workspace in workspaces {
            let key = Self.workspaceStabilityKey(for: workspace)
            if seen.insert(key).inserted {
                unique.append(workspace)
            }
        }
        return unique
    }

    /// 顶栏实际展示的项目工作区列表（无条件过滤掉非本人或无本机记录的外部任务工作区）。
    public var displayWorkspaces: [WorkspaceSummary] {
        allDeduplicatedWorkspaces.filter { isWorkspaceFocused($0) }
    }

    public var hasAnyExternalTaskWorkspace: Bool {
        allDeduplicatedWorkspaces.contains(where: \.isExternalTaskWorkspace)
    }

    /// 向 Daemon 同步锁定「仅看本人」聚焦模式，保持协议兼容。
    public func syncFocusFilterToDaemon() {
        syncFocusFilterToDaemon(force: true)
    }

    private func syncFocusFilterToDaemon(force: Bool) {
        let signature = "true|"
        if !force, lastSentFocusFilterSignature == signature {
            return
        }
        lastSentFocusFilterSignature = signature
        hasSyncedFocusFilterOnSnapshot = true
        client.send(.focusFilterUpdate(focusMineOnly: true, claimedKeys: []))
    }

    /// 顶栏当前可循环切换的 Tab 总数（优先工作区 Tab，无工作区时回落最近 6 个顶层会话）。
    public var switchableHeaderTabCount: Int {
        let wsCount = displayWorkspaces.count
        if wsCount > 0 {
            return wsCount
        }
        return min(topLevelSessions.count, 6)
    }

    /// 按顶栏顺序循环切换到下一个项目 Tab（展开态 Tab 快捷键专用）。
    @discardableResult
    public func cycleWorkspaceTab() -> Bool {
        let tabs = displayWorkspaces
        if tabs.count >= 2 {
            let currentIndex = tabs.firstIndex(where: { $0.id == selectedWorkspaceId })
            let nextIndex = currentIndex.map { ($0 + 1) % tabs.count } ?? 0
            selectWorkspace(tabs[nextIndex].id)
            return true
        }
        if tabs.isEmpty {
            let visibleSessions = Array(topLevelSessions.prefix(6))
            guard visibleSessions.count >= 2 else { return false }
            let currentIndex = visibleSessions.firstIndex(where: { $0.sessionId == selectedSessionId })
            let nextIndex = currentIndex.map { ($0 + 1) % visibleSessions.count } ?? 0
            selectSession(visibleSessions[nextIndex].sessionId)
            return true
        }
        return false
    }

    /// 切换项目工作区：同时把细粒度选择对齐到该项目的主会话。
    public func selectWorkspace(_ workspaceId: String) {
        workspaceIdBeforeInteractionAutoFocus = nil
        guard let workspace = workspaces.first(where: { $0.id == workspaceId }) else { return }
        guard isWorkspaceFocused(workspace) else {
            return
        }
        applyWorkspaceSelection(workspace)
    }

    private func focusWorkspaceForInteraction(_ workspaceId: String) {
        guard let workspace = workspaces.first(where: { $0.id == workspaceId }) else { return }
        guard isWorkspaceFocused(workspace) else {
            return
        }
        if let current = selectedWorkspaceId,
           current != workspace.id,
           workspaceIdBeforeInteractionAutoFocus == nil {
            workspaceIdBeforeInteractionAutoFocus = current
        }
        applyWorkspaceSelection(workspace)
    }

    private func applyWorkspaceSelection(_ workspace: WorkspaceSummary) {
        selectedWorkspaceId = workspace.id
        let primary = workspace.primarySessionId
        if !primary.isEmpty, sessions.contains(where: { $0.sessionId == primary }) {
            selectedSessionId = primary
        }
    }

    /// 主动清除展开态高度骤缩的粘性悬停包络。
    public func clearExpandedHeightShrinkHold() {
        expandedHeightShrinkHoldHeight = nil
    }

    /// 内容高度回调入口：钳制到合法区间，且只在变化 ≥ 1.5pt 时写入，
    /// 防止亚像素抖动把「测量 → 改窗口高度 → 再测量」变成死循环。
    public func updateDesiredExpandedHeight(_ rawHeight: CGFloat, now: Date = Date()) {
        guard rawHeight.isFinite else { return }
        let clamped = min(
            max(rawHeight, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
        let previousHeight = desiredExpandedHeight
        guard abs(previousHeight - clamped) >= 1.5 else { return }
        if isExpanded && clamped + 8 < previousHeight {
            expandedHeightShrinkHoldHeight = max(previousHeight, expandedHeightShrinkHoldHeight ?? 0)
        } else if let hold = expandedHeightShrinkHoldHeight, clamped >= hold {
            expandedHeightShrinkHoldHeight = nil
        }
        desiredExpandedHeight = clamped
    }

    /// 供悬停离岛判定使用的有效展开高度（Sticky Ghost Footprint）：
    /// 若展开态发生高度骤缩且光标尚未滑回新卡片范围，持续按旧包络高度判定（移出旧包络仍 0ms 秒收，无墙钟超时悬崖）；
    /// 一旦光标进入新卡片范围、内容重新长回/超过包络高度、或抽屉收起，立刻解除包络恢复精确判定。
    public func resolveHoverExpandedHeight(
        mouseInsideActualRect: Bool,
        now: Date = Date()
    ) -> CGFloat {
        guard let holdHeight = expandedHeightShrinkHoldHeight else {
            return desiredExpandedHeight
        }
        if mouseInsideActualRect {
            expandedHeightShrinkHoldHeight = nil
            return desiredExpandedHeight
        }
        return max(desiredExpandedHeight, holdHeight)
    }

    public func requestDiagnose(sessionId: String, episodeId: String? = nil, turnId: String? = nil) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "request_diagnose", "sessionId": sessionId]
        )
        client.send(.requestDiagnose(sessionId: sessionId, episodeId: episodeId, turnId: turnId))
        showToast(turnId == nil ? "已请求 DeepSeek 生成叙事…" : "已请求 DeepSeek 生成轮次叙事…")
    }

    public func copyToClipboard(_ text: String, toast: String = "已复制到剪贴板") {
        guard !text.isEmpty else { return }
        AppTraceRecorder.shared.record("user_action", data: ["action": "copy_to_clipboard"])
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        showToast(toast)
    }

    // MARK: - Session Hygiene

    private static let maxPersistedHygieneRecords = 200

    private static func readHygieneSnoozeRecords(from defaults: UserDefaults) -> [String: PersistedHygieneSnoozeRecord] {
        guard let data = defaults.data(forKey: VigilPreferenceKeys.hygieneSnoozeRecords),
              let decoded = try? JSONDecoder().decode([String: PersistedHygieneSnoozeRecord].self, from: data) else {
            return [:]
        }
        return decoded
    }

    private func persistHygieneSnoozeRecords() {
        if hygieneSnoozeRecords.count > Self.maxPersistedHygieneRecords {
            let trimmedKeys = hygieneSnoozeRecords
                .sorted { $0.value.recordedAtMs > $1.value.recordedAtMs }
                .prefix(Self.maxPersistedHygieneRecords)
                .map(\.key)
            let keep = Set(trimmedKeys)
            hygieneSnoozeRecords = hygieneSnoozeRecords.filter { keep.contains($0.key) }
        }
        if let data = try? JSONEncoder().encode(hygieneSnoozeRecords) {
            userDefaults.set(data, forKey: VigilPreferenceKeys.hygieneSnoozeRecords)
        }
    }

    private static func readHygieneCompletionPeekShownSessionIds(from defaults: UserDefaults) -> Set<String> {
        let array = defaults.stringArray(forKey: VigilPreferenceKeys.hygieneCompletionPeekShownSessionIds) ?? []
        return Set(array.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
    }

    private func persistHygieneCompletionPeekShownSessionIds() {
        var items = Array(hygieneCompletionPeekShownSessionIds)
        if items.count > Self.maxPersistedHygieneRecords {
            items = Array(items.suffix(Self.maxPersistedHygieneRecords))
            hygieneCompletionPeekShownSessionIds = Set(items)
        }
        userDefaults.set(items, forKey: VigilPreferenceKeys.hygieneCompletionPeekShownSessionIds)
    }

    public func snoozeSessionHygiene(
        sessionId: String,
        currentTurnCount: Int,
        compactionCount: Int = 0,
        mode: String = "session",
        turns: Int? = nil,
        durationMs: Int? = nil,
        contextFillRatio: Double? = nil,
        traceId: String? = nil,
        severity: HygieneDecisionSeverity? = nil,
        now: Date = Date()
    ) {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let normalizedMode: String = {
            switch mode {
            case "false_positive", "cooldown", "session":
                return mode
            default:
                return "session"
            }
        }()

        let nowMs = now.timeIntervalSince1970 * 1000.0
        let resolvedTurns: Int? = normalizedMode == "cooldown" ? max(1, turns ?? 10) : nil
        let resolvedDurationMs: Int? = normalizedMode == "cooldown" ? max(1_000, durationMs ?? 1_800_000) : nil
        let untilTurn = resolvedTurns.map { currentTurnCount + $0 }
        let untilTimestampMs = resolvedDurationMs.map { nowMs + Double($0) }

        let previousRecord = hygieneSnoozeRecords[trimmed]
        let previousUntilTurn = snoozedHygieneUntilTurn[trimmed]

        hygieneSnoozeRecords[trimmed] = PersistedHygieneSnoozeRecord(
            mode: normalizedMode,
            compactionCountAtSuppression: compactionCount,
            untilTurn: untilTurn,
            untilTimestampMs: untilTimestampMs,
            suppressedContextRatio: contextFillRatio,
            suppressedSeverityRaw: severity?.rawValue,
            recordedAtMs: nowMs
        )
        persistHygieneSnoozeRecords()

        if let untilTurn {
            snoozedHygieneUntilTurn[trimmed] = untilTurn
        } else {
            snoozedHygieneUntilTurn.removeValue(forKey: trimmed)
        }

        let requestId = UUID().uuidString
        pendingHygieneSnoozeRollbacks[requestId] = (
            sessionId: trimmed,
            previousRecord: previousRecord,
            previousUntilTurn: previousUntilTurn
        )

        let trimmedTraceId = traceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedTraceId = (trimmedTraceId?.isEmpty == false) ? trimmedTraceId : nil
        client.send(.hygieneSnooze(
            requestId: requestId,
            sessionId: trimmed,
            mode: normalizedMode,
            turns: resolvedTurns,
            durationMs: resolvedDurationMs,
            contextFillRatio: contextFillRatio,
            traceId: resolvedTraceId
        ))
    }

    public func markSessionHygieneFalsePositive(
        sessionId: String,
        traceId: String? = nil,
        compactionCount: Int = 0,
        contextFillRatio: Double? = nil
    ) {
        let trimmedSessionId = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSessionId.isEmpty else { return }
        snoozeSessionHygiene(
            sessionId: trimmedSessionId,
            currentTurnCount: 0,
            compactionCount: compactionCount,
            mode: "false_positive",
            contextFillRatio: contextFillRatio,
            traceId: traceId
        )
        if let trimmedTraceId = traceId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !trimmedTraceId.isEmpty {
            submitImmuneTraceFeedback(
                traceId: trimmedTraceId,
                feedback: ImmuneUserFeedback.falsePositive.rawValue,
                note: nil,
                sessionId: trimmedSessionId,
                showFeedbackToast: false
            )
        }
        showToast("已标为误报，本会话不再提醒 ✓")
    }

    public func acknowledgeSessionHygieneAction(hygiene: SessionHygieneReport) {
        snoozeSessionHygiene(
            sessionId: hygiene.sessionId,
            currentTurnCount: hygiene.turnCount,
            compactionCount: hygiene.compactionCount,
            mode: "cooldown",
            turns: 10,
            durationMs: 1_800_000,
            contextFillRatio: hygiene.contextFillRatio,
            traceId: hygiene.traceId,
            severity: hygiene.decision?.severity
        )
    }

    public func isSessionHygieneSnoozed(
        for hygiene: SessionHygieneReport,
        now: Date = Date()
    ) -> Bool {
        let trimmed = hygiene.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        if let record = hygieneSnoozeRecords[trimmed] {
            switch record.mode {
            case "false_positive":
                return true
            case "session":
                if hygiene.compactionCount > record.compactionCountAtSuppression {
                    return false
                }
                if hygiene.decision?.severity == .urgent,
                   record.suppressedSeverityRaw != HygieneDecisionSeverity.urgent.rawValue {
                    return false
                }
                return true
            case "cooldown":
                if hygiene.compactionCount > record.compactionCountAtSuppression {
                    return false
                }
                let nowMs = now.timeIntervalSince1970 * 1000.0
                let withinTurn = record.untilTurn.map { hygiene.turnCount < $0 } ?? false
                let withinTime = record.untilTimestampMs.map { nowMs < $0 } ?? false
                return withinTurn && withinTime
            default:
                break
            }
        }

        if let untilTurn = snoozedHygieneUntilTurn[trimmed] {
            return hygiene.turnCount < untilTurn
        }
        return false
    }

    public func isSessionHygieneSnoozed(
        sessionId: String,
        currentTurnCount: Int,
        now: Date = Date()
    ) -> Bool {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        if let record = hygieneSnoozeRecords[trimmed] {
            switch record.mode {
            case "false_positive", "session":
                return true
            case "cooldown":
                let nowMs = now.timeIntervalSince1970 * 1000.0
                let withinTurn = record.untilTurn.map { currentTurnCount < $0 } ?? false
                let withinTime = record.untilTimestampMs.map { nowMs < $0 } ?? false
                return withinTurn && withinTime
            default:
                break
            }
        }

        guard let untilTurn = snoozedHygieneUntilTurn[trimmed] else {
            return false
        }
        return currentTurnCount < untilTurn
    }

    public func trashSessionTempFiles(sessionId: String, paths: [String], workspaceCwd: String?) {
        let result = SessionHygieneCleaner.trashTempItems(paths, workspaceCwd: workspaceCwd)
        if result.trashedCount > 0 {
            let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                recordCleanedHygieneSession(trimmed, paths: paths)
            }
            let sizeLabel = SessionHygieneCleaner.formatBytes(result.freedBytes)
            showToast("已移入废纸篓 \(result.trashedCount) 项（释放 \(sizeLabel)，可在废纸篓还原）")
        } else {
            showToast("没有可安全清理的临时文件")
        }
    }

    @discardableResult
    public func revealSessionFootprintInFinder(path: String) -> Bool {
        let ok = SessionHygieneCleaner.revealInFinder(path: path)
        if !ok {
            showToast("目录或文件已不存在")
        }
        return ok
    }

    /// 精准切回宿主会话面板（Antigravity 直达目标对话 / 多窗口 IDE 前置对应项目窗口），
    /// 并在未钉住时顺滑收起灵动岛让出视野。
    public func activateSessionPanel(
        sessionIds: [String],
        projectName: String,
        cwd: String,
        agentType: String,
        terminal: TerminalRoutingHint? = nil,
        triggerSource: String = "manual"
    ) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "activate_session_panel",
                "agentType": agentType,
                "project": projectName,
                "sessionIdsCount": String(sessionIds.count),
                "triggerSource": triggerSource,
            ]
        )

        var enrichedIds: [String] = []
        for rawId in sessionIds {
            let trimmed = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if !enrichedIds.contains(trimmed) { enrichedIds.append(trimmed) }
            if let matched = rawSessions.first(where: { $0.sessionId == trimmed }),
               let parent = matched.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !parent.isEmpty,
               !enrichedIds.contains(parent) {
                enrichedIds.append(parent)
            }
        }

        let snapshotSessions = rawSessions
        let resolvedTerminal = terminal
            ?? enrichedIds.lazy.compactMap { id in
                snapshotSessions.first(where: { $0.sessionId == id })?.terminal
            }.first
            ?? snapshotSessions.first(where: {
                !cwd.isEmpty && $0.cwd == cwd && $0.terminal != nil
            })?.terminal

        let startedAt = CFAbsoluteTimeGetCurrent()
        if !isPinned && !hasMandatoryPendingInteraction {
            setExpanded(false)
        }

        Task { @MainActor [weak self] in
            let outcome = await HostWindowNavigator.navigateToSession(
                sessionIds: enrichedIds,
                projectName: projectName,
                cwd: cwd,
                agentType: agentType,
                terminal: resolvedTerminal
            )
            guard let self else { return }
            AppTraceRecorder.shared.record(
                "session_panel_navigated",
                data: [
                    "agentType": agentType,
                    "project": projectName,
                    "outcome": String(describing: outcome),
                    "elapsedMs": String(Int((CFAbsoluteTimeGetCurrent() - startedAt) * 1000)),
                ]
            )
            switch outcome {
            case .switchedPanel, .activatedWindow:
                break
            case .needsAccessibilityPermission:
                self.showToast("请在系统设置中允许 Vigil 辅助功能，以直达对应会话面板")
            case .appNotFound:
                self.showToast("未找到运行中的目标应用")
            }
        }
    }

    /// 兼容旧签名：切回当前工作区对应的宿主应用。
    public func activateHostApp(agentType: String) {
        activateSessionPanel(
            sessionIds: [],
            projectName: selectedWorkspace?.projectName ?? "",
            cwd: selectedWorkspace?.cwd ?? "",
            agentType: agentType
        )
    }

    /// 默认调用系统浏览器打开外链；测试可注入拦截桩避免 XCTest 拉起真实浏览器。
    @ObservationIgnored internal var externalURLOpener: (String) -> Bool = {
        HostWindowNavigator.openIssueURL($0)
    }

    public func openExternalURL(_ urlString: String, toastMessage: String? = nil) {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if !hasMandatoryPendingInteraction {
            setExpanded(false)
        }
        if externalURLOpener(trimmed) {
            if let toastMessage, !toastMessage.isEmpty {
                showToast(toastMessage)
            }
        }
    }

    /// 解析无头外部任务（Multica / Linear / GitHub 等）的浏览器直达链接：
    /// 优先取当前子任务自己的 `issueUrl` 或按 `issueTree` 节点 ID 推导子单页 URL，最后回落主需求页 URL。
    /// 仅在工作目录属于无头托管目录（`/multica_workspaces/` 或 `/workdir`）、外部任务工作区、无头托管波次
    /// 或波次携带外部链接且无本地终端路由时生效，确保本地终端 / IDE 会话依然优先跳转原生窗口。
    func resolvedExternalTaskURL(
        for wave: WorkWave?,
        in workspace: WorkspaceSummary?,
        candidateCwds: [String],
        issueIdHint: String? = nil,
        terminal: TerminalRoutingHint?
    ) -> String? {
        let cleanCwds = candidateCwds
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let isHeadlessWorkdir = !cleanCwds.isEmpty && cleanCwds.allSatisfy {
            $0.contains("/multica_workspaces/") || $0.hasSuffix("/workdir")
        }
        let hasExternalTaskLink = nonEmptyTrimmed(wave?.externalTask?.issueUrl) != nil
            || nonEmptyTrimmed(wave?.externalTask?.rootIssueUrl) != nil
        let isExternalContext = workspace?.isExternalTaskWorkspace == true
            || wave?.isHeadlessOrchestrated == true
            || hasExternalTaskLink
        guard isHeadlessWorkdir || (isExternalContext && terminal == nil) else {
            return nil
        }

        if let directUrl = nonEmptyTrimmed(wave?.externalTask?.issueUrl) {
            return directUrl
        }

        let req = workspace?.externalTaskRequirement ?? wave?.externalTask
        if let req {
            let targetNode: ExternalTaskNode? = {
                if let wave, let workspace, let node = resolvedNode(for: wave, in: workspace) {
                    return node
                }
                if let hint = nonEmptyTrimmed(issueIdHint),
                   let tree = req.issueTree {
                    return tree.first(where: {
                        $0.id == hint || $0.identifier.caseInsensitiveCompare(hint) == .orderedSame
                    })
                }
                return nil
            }()
            if let node = targetNode,
               let derived = Self.derivedExternalNodeURL(nodeId: node.id, in: req) {
                return derived
            }
        }

        return nonEmptyTrimmed(wave?.externalTask?.rootIssueUrl)
            ?? nonEmptyTrimmed(workspace?.externalTaskRequirement?.issueUrl)
            ?? nonEmptyTrimmed(workspace?.externalTaskRequirement?.rootIssueUrl)
    }

    private static func derivedExternalNodeURL(nodeId: String, in req: ExternalTaskContext) -> String? {
        let trimmedNodeId = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedNodeId.isEmpty else { return nil }
        if trimmedNodeId == req.rootIssueId,
           let url = req.rootIssueUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !url.isEmpty {
            return url
        }
        if trimmedNodeId == req.issueId,
           let url = req.issueUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !url.isEmpty {
            return url
        }
        guard let base = (req.rootIssueUrl ?? req.issueUrl)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !base.isEmpty,
              let parsed = URL(string: base) else {
            return nil
        }
        let last = parsed.lastPathComponent
        guard !last.isEmpty, last != "/" else { return base }
        return parsed.deletingLastPathComponent().appendingPathComponent(trimmedNodeId).absoluteString
    }

    public func activateWavePanel(_ wave: WorkWave, workspace: WorkspaceSummary?) {
        let resolvedWorkspace = workspace ?? selectedWorkspace
        let workerCwds: [String] = wave.workers.compactMap { worker in
            sessions.first(where: { $0.sessionId == worker.sessionId })?.cwd
        }.filter { !$0.isEmpty }
        let candidateCwds = workerCwds.isEmpty
            ? [resolvedWorkspace?.cwd].compactMap { $0 }.filter { !$0.isEmpty }
            : workerCwds
        var ids = wave.workers.map(\.sessionId)
        if !wave.primarySessionId.isEmpty, !ids.contains(wave.primarySessionId) {
            ids.insert(wave.primarySessionId, at: 0)
        }
        if let orchestratorId = wave.orchestratorWorker?.sessionId,
           !orchestratorId.isEmpty,
           !ids.contains(orchestratorId) {
            ids.insert(orchestratorId, at: 0)
        }
        if let wsPrimary = resolvedWorkspace?.primarySessionId,
           !wsPrimary.isEmpty,
           !ids.contains(wsPrimary) {
            ids.append(wsPrimary)
        }
        let targetCwd = candidateCwds.first ?? resolvedWorkspace?.cwd ?? ""
        let targetAgentType = wave.orchestratorAgentType
            ?? wave.agentTypes.first
            ?? wave.workers.first?.agentType
            ?? resolvedWorkspace?.agentTypes.first
            ?? "antigravity"
        let snapshotSessions = rawSessions
        let resolvedTerminal = ids.lazy.compactMap { id in
            snapshotSessions.first(where: { $0.sessionId == id })?.terminal
        }.first ?? snapshotSessions.first(where: {
            !targetCwd.isEmpty && $0.cwd == targetCwd && $0.terminal != nil
        })?.terminal
        if let externalUrl = resolvedExternalTaskURL(
            for: wave,
            in: resolvedWorkspace,
            candidateCwds: candidateCwds,
            terminal: resolvedTerminal
        ) {
            openExternalURL(externalUrl)
            return
        }
        activateSessionPanel(
            sessionIds: ids,
            projectName: resolvedWorkspace?.projectName ?? "",
            cwd: targetCwd,
            agentType: targetAgentType,
            terminal: resolvedTerminal
        )
    }

    // MARK: - SmartFlow 经验沉淀工坊

    public struct AssetScopeTab: Identifiable, Equatable {
        public let id: String
        public let label: String
        public let count: Int
    }

    public var pendingAssetCount: Int { assetCandidates.count }

    /// 项目深度复盘各项目的待审建议总数。
    public var retrospectivePendingItemCount: Int {
        (projectRetrospective?.projects ?? []).reduce(0) { partial, project in
            partial + max(0, project.pendingItemCount)
        }
    }

    /// 规则待审总数 = 自动捕捉实时待审 + 项目深度复盘待审（两者合并，不互相吞掉）。
    public var totalPendingRuleReviewCount: Int {
        assetCandidates.count + retrospectivePendingItemCount
    }

    /// 侧边栏/规则角标计数：合并实时待审候选与项目深度复盘待审；两者均为 0 时兼容历史未读计数。
    public var assetsPendingBadgeCount: Int {
        let total = totalPendingRuleReviewCount
        if total > 0 {
            return total
        }
        return unreadDistillCandidateCount
    }

    public var filteredAssetCandidates: [AssetCandidate] {
        filterAssetCandidates(assetCandidates, scope: selectedAssetScope)
    }

    public func filterAssetCandidates(
        _ candidates: [AssetCandidate],
        scope: String
    ) -> [AssetCandidate] {
        switch scope {
        case "all":
            guard let activeProject = selectedWorkspace?.projectName, !activeProject.isEmpty else {
                return candidates
            }
            let prioritized = candidates.filter { $0.scope != "global" && $0.projectName == activeProject }
            guard !prioritized.isEmpty else { return candidates }
            let rest = candidates.filter { !($0.scope != "global" && $0.projectName == activeProject) }
            return prioritized + rest
        case "global":
            return candidates.filter { $0.scope == "global" }
        default:
            return candidates.filter { $0.projectName == scope && $0.scope != "global" }
        }
    }

    public var assetScopeTabs: [AssetScopeTab] {
        assetScopeTabs(for: assetCandidates)
    }

    public func assetScopeTabs(for candidates: [AssetCandidate]) -> [AssetScopeTab] {
        var tabs: [AssetScopeTab] = [
            AssetScopeTab(id: "all", label: "全部", count: candidates.count)
        ]

        var globalCount = 0
        var projectCounts: [String: Int] = [:]
        for candidate in candidates {
            if candidate.scope == "global" {
                globalCount += 1
            } else if !candidate.projectName.isEmpty {
                projectCounts[candidate.projectName, default: 0] += 1
            }
        }

        let activeProject = selectedWorkspace?.projectName
        if let activeProject, let count = projectCounts[activeProject], count > 0 {
            tabs.append(AssetScopeTab(id: activeProject, label: activeProject, count: count))
        }

        let remainingProjects = projectCounts
            .filter { $0.key != activeProject && $0.value > 0 }
            .sorted { lhs, rhs in
                if lhs.value == rhs.value { return lhs.key < rhs.key }
                return lhs.value > rhs.value
            }

        for (project, count) in remainingProjects {
            tabs.append(AssetScopeTab(id: project, label: project, count: count))
        }

        if globalCount > 0 {
            tabs.append(AssetScopeTab(id: "global", label: "全局通用", count: globalCount))
        }

        return tabs
    }

    public func setDrawerMode(_ mode: DrawerMode) {
        guard drawerMode != mode else { return }
        drawerMode = mode
        if mode == .assets {
            if selectedAssetScope == "all",
               let activeProject = selectedWorkspace?.projectName,
               !activeProject.isEmpty,
               assetCandidates.contains(where: { $0.scope != "global" && $0.projectName == activeProject }) {
                selectedAssetScope = activeProject
            } else if !assetScopeTabs.contains(where: { $0.id == selectedAssetScope }) {
                selectedAssetScope = "all"
            }
        }
    }

    public func toggleDrawerMode() {
        setDrawerMode(drawerMode == .runtime ? .assets : .runtime)
    }

    public func selectAssetScope(_ scopeId: String) {
        if scopeId == "all" || assetScopeTabs.contains(where: { $0.id == scopeId }) {
            selectedAssetScope = scopeId
        } else {
            selectedAssetScope = "all"
        }
    }

    public func aiReview(for candidate: AssetCandidate) -> AssetAiReview? {
        assetReviewsByCandidateId[candidate.id] ?? candidate.aiReview
    }

    public func requestAssetAiReview(candidateId: String, force: Bool = false) {
        guard !inFlightAssetReviewIds.contains(candidateId) else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "request_asset_ai_review",
                "candidateId": candidateId,
                "force": force ? "true" : "false",
            ]
        )
        assetReviewErrorByCandidateId.removeValue(forKey: candidateId)
        inFlightAssetReviewIds.insert(candidateId)
        scheduleAssetReviewTimeout(for: candidateId, timeoutMessage: "AI 复核请求超时，请稍后重试")
        client.send(.assetAiReview(candidateId: candidateId, force: force))
    }

    public func requestAssetAiRefine(
        candidateId: String,
        instruction: String,
        currentTitle: String? = nil,
        currentDraft: String? = nil,
        currentExportKind: AssetExportKind? = nil
    ) {
        let trimmed = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard !inFlightAssetReviewIds.contains(candidateId) else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "request_asset_ai_refine",
                "candidateId": candidateId,
            ]
        )
        assetReviewErrorByCandidateId.removeValue(forKey: candidateId)
        inFlightAssetReviewIds.insert(candidateId)
        scheduleAssetReviewTimeout(for: candidateId, timeoutMessage: "AI 改写请求超时，请稍后重试")
        client.send(
            .assetAiRefine(
                candidateId: candidateId,
                instruction: trimmed,
                currentTitle: currentTitle,
                currentDraft: currentDraft,
                currentExportKind: currentExportKind
            )
        )
    }

    public func applyAssetAiReviewResult(
        candidateId: String,
        ok: Bool,
        review: AssetAiReview?,
        error: String?
    ) {
        assetReviewTimeoutTasks.removeValue(forKey: candidateId)?.cancel()
        inFlightAssetReviewIds.remove(candidateId)
        if ok, let review {
            assetReviewsByCandidateId[candidateId] = review
            assetReviewErrorByCandidateId.removeValue(forKey: candidateId)
        } else {
            let trimmedError = error?.trimmingCharacters(in: .whitespacesAndNewlines)
            assetReviewErrorByCandidateId[candidateId] = (trimmedError?.isEmpty == false)
                ? trimmedError
                : "AI 复核失败，请稍后重试"
        }
    }

    public func restoreAssetAiReview(_ review: AssetAiReview?, for candidateId: String) {
        assetReviewTimeoutTasks.removeValue(forKey: candidateId)?.cancel()
        inFlightAssetReviewIds.remove(candidateId)
        assetReviewErrorByCandidateId.removeValue(forKey: candidateId)
        if let review {
            assetReviewsByCandidateId[candidateId] = review
        } else {
            assetReviewsByCandidateId.removeValue(forKey: candidateId)
        }
    }

    private func scheduleAssetReviewTimeout(for candidateId: String, timeoutMessage: String) {
        assetReviewTimeoutTasks[candidateId]?.cancel()
        assetReviewTimeoutTasks[candidateId] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 40_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.inFlightAssetReviewIds.remove(candidateId)
            self.assetReviewTimeoutTasks.removeValue(forKey: candidateId)
            if self.assetReviewErrorByCandidateId[candidateId] == nil {
                self.assetReviewErrorByCandidateId[candidateId] = timeoutMessage
            }
        }
    }

    private func clearInFlightAssetReviews() {
        for task in assetReviewTimeoutTasks.values {
            task.cancel()
        }
        assetReviewTimeoutTasks.removeAll()
        inFlightAssetReviewIds.removeAll()
    }

    public func inFlightAssetAction(for candidateId: String) -> AssetDecisionAction? {
        inFlightAssetActions[candidateId]
    }

    public func submitAssetDecision(
        candidateId: String,
        action: AssetDecisionAction,
        targetOptionId: String? = nil,
        overrideDraft: AssetOverrideDraft? = nil,
        dismissReason: AssetDismissReason? = nil
    ) {
        guard !inFlightAssetIds.contains(candidateId) else { return }
        var traceData: [String: String] = [
            "action": "submit_asset_decision",
            "candidateId": candidateId,
            "decision": action.rawValue,
        ]
        if let targetOptionId {
            traceData["targetOptionId"] = targetOptionId
        }
        if let dismissReason {
            traceData["dismissReason"] = dismissReason.rawValue
        }
        if let overrideDraft {
            traceData["overrideOrigin"] = overrideDraft.origin
        }
        AppTraceRecorder.shared.record("user_action", data: traceData)
        inFlightAssetIds.insert(candidateId)
        inFlightAssetActions[candidateId] = action
        if let idx = assetCandidates.firstIndex(where: { $0.id == candidateId }) {
            let removed = assetCandidates.remove(at: idx)
            optimisticRemovedAssets[candidateId] = (candidate: removed, index: idx)
            unreadDistillCandidateIds.remove(candidateId)
            highlightedFreshCandidateIds.remove(candidateId)
            if unreadDistillCandidateCount > 0 {
                unreadDistillCandidateCount = max(0, unreadDistillCandidateCount - 1)
            }
            if selectedAssetScope != "all", filteredAssetCandidates.isEmpty {
                selectedAssetScope = "all"
            }
            switch action {
            case .dismiss:
                showToast("已忽略")
            case .archiveCovered:
                showToast("已归档")
            case .promote:
                markDistilledAssetNewlyEnabled(candidateId)
                showToast("已在后台启用规则…")
            }
        } else if action == .promote {
            markDistilledAssetNewlyEnabled(candidateId)
        }
        client.send(
            .assetDecision(
                AssetDecisionRequest(
                    candidateId: candidateId,
                    action: action,
                    targetOptionId: targetOptionId,
                    overrideDraft: overrideDraft,
                    dismissReason: dismissReason
                )
            )
        )
    }

    public func applyAssetCandidatesUpdate(
        _ candidates: [AssetCandidate],
        lastDecision: AssetDecisionResult? = nil,
        rejectedCandidates: [RejectedAtomRecord]? = nil,
        distillPolicy: DistillPolicyConfig? = nil,
        migrationNotice: UpgradeMigrationNotice? = nil,
        legacyAuditFindings: [LegacyAssetAuditFinding]? = nil,
        idleBudgetStatus: DistillIdleBudgetStatus? = nil,
        liveDistillPrompts: [LiveDistillPrompt]? = nil,
        unreadCandidateCount: Int? = nil,
        unreadCandidateIds: [String]? = nil,
        distilledObservability: DistilledObservabilitySnapshot? = nil,
        totalRejectedCount: Int? = nil
    ) {
        if !distillScanIncludedAi {
            distillScanTimeoutTask?.cancel()
            distillScanTimeoutTask = nil
            isDistillScanning = false
            distillScanIncludedAi = false
        }

        var resolvedCandidates = candidates
        if let decision = lastDecision {
            let saved = optimisticRemovedAssets.removeValue(forKey: decision.candidateId)
            if !decision.ok {
                if decision.action == .promote {
                    removeNewlyEnabledDistilledAsset(decision.candidateId)
                }
                if let saved, !resolvedCandidates.contains(where: { $0.id == saved.candidate.id }) {
                    let insertIdx = min(saved.index, resolvedCandidates.count)
                    resolvedCandidates.insert(saved.candidate, at: insertIdx)
                }
            }
        }
        if !optimisticRemovedAssets.isEmpty {
            let stillPendingIds = Set(optimisticRemovedAssets.keys)
            resolvedCandidates.removeAll { stillPendingIds.contains($0.id) }
        }

        if assetCandidates != resolvedCandidates {
            assetCandidates = resolvedCandidates
        }
        if let rejectedCandidates, rejectedAssetCandidates != rejectedCandidates {
            rejectedAssetCandidates = rejectedCandidates
        }
        if totalRejectedCount != nil || rejectedCandidates != nil {
            let nextTotalRejected = max(totalRejectedCount ?? 0, rejectedAssetCandidates.count)
            if totalRejectedCandidateCount != nextTotalRejected {
                totalRejectedCandidateCount = nextTotalRejected
            }
        }
        if let distillPolicy, self.distillPolicy != distillPolicy {
            self.distillPolicy = distillPolicy
        }
        if let migrationNotice {
            if distillMigrationNotice != migrationNotice {
                distillMigrationNotice = migrationNotice
            }
        } else if distillPolicy != nil {
            if distillMigrationNotice != nil {
                distillMigrationNotice = nil
            }
        }
        if let legacyAuditFindings {
            if legacyAssetAuditFindings != legacyAuditFindings {
                legacyAssetAuditFindings = legacyAuditFindings
            }
            let validFindingIds = Set(legacyAuditFindings.map(\.id))
            for staleId in inFlightLegacyAuditIds where !validFindingIds.contains(staleId) {
                inFlightLegacyAuditIds.remove(staleId)
                legacyAuditActionTimeoutTasks.removeValue(forKey: staleId)?.cancel()
            }
        }
        if let idleBudgetStatus, distillIdleBudgetStatus != idleBudgetStatus {
            distillIdleBudgetStatus = idleBudgetStatus
        }
        if (distillIdleBudgetStatus?.pendingSemanticCount ?? 0) == 0 {
            hasMoreAiDistillPendingAfterLastRun = false
        }
        if let distilledObservability {
            if self.distilledObservability != distilledObservability {
                if hasPendingDowngradeEvolution, let previousObs = self.distilledObservability {
                    let prevIds = Set(previousObs.activeRules.map(\.assetId))
                    let addedIds = distilledObservability.activeRules
                        .map(\.assetId)
                        .filter { !prevIds.contains($0) }
                    for addedId in addedIds {
                        highlightedNewlyEnabledAssetIds.insert(addedId)
                    }
                    if !addedIds.isEmpty {
                        hasPendingDowngradeEvolution = false
                    }
                }
                self.distilledObservability = distilledObservability
            }
            reconcileInFlightPromoteGlobalActions(with: distilledObservability)
            reconcileInFlightDemoteProjectActions(with: distilledObservability)
        }
        if let liveDistillPrompts, self.liveDistillPrompts != liveDistillPrompts {
            self.liveDistillPrompts = liveDistillPrompts
        }
        let validIds = Set(resolvedCandidates.map(\.id))
        let resolvedUnreadIds: Set<String>
        let nextUnreadCount: Int
        if let unreadCandidateIds {
            let filteredIds = unreadCandidateIds.filter { optimisticRemovedAssets[$0] == nil && validIds.contains($0) }
            resolvedUnreadIds = Set(filteredIds)
            if let unreadCandidateCount {
                nextUnreadCount = max(0, unreadCandidateCount - optimisticRemovedAssets.count)
            } else {
                nextUnreadCount = resolvedUnreadIds.count
            }
        } else {
            nextUnreadCount = max(0, (unreadCandidateCount ?? resolvedCandidates.count) - optimisticRemovedAssets.count)
            if nextUnreadCount > 0 {
                let fallbackIds = resolvedCandidates.enumerated()
                    .sorted { lhs, rhs in
                        if lhs.element.latestAt != rhs.element.latestAt {
                            return lhs.element.latestAt > rhs.element.latestAt
                        }
                        return lhs.offset < rhs.offset
                    }
                    .prefix(nextUnreadCount)
                    .map(\.element.id)
                resolvedUnreadIds = Set(fallbackIds)
            } else {
                resolvedUnreadIds = []
            }
        }
        if unreadDistillCandidateCount != nextUnreadCount {
            unreadDistillCandidateCount = nextUnreadCount
        }
        if unreadDistillCandidateIds != resolvedUnreadIds {
            unreadDistillCandidateIds = resolvedUnreadIds
        }
        let nextHighlightedFresh = highlightedFreshCandidateIds.intersection(validIds)
        if highlightedFreshCandidateIds != nextHighlightedFresh {
            highlightedFreshCandidateIds = nextHighlightedFresh
        }
        for candidate in resolvedCandidates {
            guard let candidateReview = candidate.aiReview else { continue }
            if let existing = assetReviewsByCandidateId[candidate.id] {
                if candidateReview.reviewedAt > existing.reviewedAt {
                    assetReviewsByCandidateId[candidate.id] = candidateReview
                }
            } else {
                assetReviewsByCandidateId[candidate.id] = candidateReview
            }
        }
        for existingId in Array(assetReviewsByCandidateId.keys) where !validIds.contains(existingId) {
            assetReviewsByCandidateId.removeValue(forKey: existingId)
        }
        for errorId in Array(assetReviewErrorByCandidateId.keys) where !validIds.contains(errorId) {
            assetReviewErrorByCandidateId.removeValue(forKey: errorId)
        }
        for reviewId in inFlightAssetReviewIds where !validIds.contains(reviewId) {
            inFlightAssetReviewIds.remove(reviewId)
            assetReviewTimeoutTasks.removeValue(forKey: reviewId)?.cancel()
        }
        var nextInFlight = inFlightAssetIds.intersection(validIds.union(Set(optimisticRemovedAssets.keys)))
        if let decidedId = lastDecision?.candidateId {
            nextInFlight.remove(decidedId)
        }
        if inFlightAssetIds != nextInFlight {
            inFlightAssetIds = nextInFlight
        }
        for staleId in Array(inFlightAssetActions.keys) where !nextInFlight.contains(staleId) {
            inFlightAssetActions.removeValue(forKey: staleId)
        }
        if selectedAssetScope != "all", filteredAssetCandidates.isEmpty {
            selectedAssetScope = "all"
        }
        if let decision = lastDecision, !decision.message.isEmpty {
            let suppressRedundantToast = decision.ok && (decision.action == .dismiss || decision.action == .archiveCovered)
            if !suppressRedundantToast {
                showToast(decision.message)
            }
        }
    }

    // MARK: - Distillation v2 Queries & Actions

    /// 按项目名/作用域匹配当前工作区关联的最新一条高置信实时沉淀提示（先精确匹配 projectKey/projectName，全局提示可回落匹配）。
    public func liveDistillPrompt(forWorkspace workspace: WorkspaceSummary) -> LiveDistillPrompt? {
        guard distillPolicy.liveStripEnabled else { return nil }
        guard !liveDistillPrompts.isEmpty else { return nil }

        let normalizedWorkspaceCwd = Self.normalizedPathForMatching(workspace.cwd)
        let normalizedWorkspaceId = workspace.id.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedWorkspaceProject = workspace.projectName.trimmingCharacters(in: .whitespacesAndNewlines)

        let sortedPrompts = liveDistillPrompts.sorted { lhs, rhs in
            if lhs.createdAt == rhs.createdAt {
                return lhs.promptId < rhs.promptId
            }
            return lhs.createdAt > rhs.createdAt
        }

        // 1) 先精确匹配 projectKey（cwd 或 workspace.id）
        if let byProjectKey = sortedPrompts.first(where: { prompt in
            guard !Self.isGlobalPrompt(prompt) else { return false }
            guard let rawKey = prompt.draftProjectKey ?? prompt.draft?.projectKey else { return false }
            let normalizedKey = Self.normalizedPathForMatching(rawKey)
            guard !normalizedKey.isEmpty else { return false }
            return (!normalizedWorkspaceCwd.isEmpty && normalizedKey == normalizedWorkspaceCwd)
                || (!normalizedWorkspaceId.isEmpty && normalizedKey == normalizedWorkspaceId)
        }) {
            return byProjectKey
        }

        // 2) 再按非全局项目名精确匹配
        if !normalizedWorkspaceProject.isEmpty,
           let byProjectName = sortedPrompts.first(where: { prompt in
               guard !Self.isGlobalPrompt(prompt) else { return false }
               let promptProject = prompt.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
               let draftProject = prompt.draft?.projectName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
               return promptProject == normalizedWorkspaceProject || draftProject == normalizedWorkspaceProject
           }) {
            return byProjectName
        }

        // 3) 最后回落到全局高置信提示
        return sortedPrompts.first(where: { Self.isGlobalPrompt($0) })
    }

    /// 按 assetId 或 title 匹配托管资产对应的只读复检告警（优先返回 warn 级别）。
    public func legacyAuditFinding(forArtifact artifact: ManagedArtifactItem) -> LegacyAssetAuditFinding? {
        let artifactId = artifact.id.trimmingCharacters(in: .whitespacesAndNewlines)
        if !artifactId.isEmpty {
            let byId = legacyAssetAuditFindings.filter {
                $0.assetId.trimmingCharacters(in: .whitespacesAndNewlines) == artifactId
            }
            if let match = byId.first(where: { $0.severity == "warn" }) ?? byId.first {
                return match
            }
        }
        let normalizedTitle = artifact.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedTitle.isEmpty else { return nil }
        let byTitle = legacyAssetAuditFindings.filter {
            $0.title.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedTitle
        }
        return byTitle.first(where: { $0.severity == "warn" }) ?? byTitle.first
    }

    public func updateDistillPolicy(_ patch: DistillPolicyPatch) {
        let nextPolicy = distillPolicy.applying(patch)
        if nextPolicy != distillPolicy {
            distillPolicy = nextPolicy
        }
        if let nextBudgetLimit = patch.idleSemanticBudgetPerDay,
           let currentBudget = distillIdleBudgetStatus {
            distillIdleBudgetStatus = DistillIdleBudgetStatus(
                usedToday: currentBudget.usedToday,
                dailyLimit: max(0, nextBudgetLimit),
                dateKey: currentBudget.dateKey,
                hasLlmConfigured: currentBudget.hasLlmConfigured,
                pendingSemanticCount: currentBudget.pendingSemanticCount,
                lastRunModel: currentBudget.lastRunModel,
                manualDefaultMigratedNotice: currentBudget.manualDefaultMigratedNotice
            )
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "update_distill_policy"]
        )
        client.send(.distillPolicyUpdate(patch: patch))
    }

    public func markDistillCandidatesSeen() {
        guard unreadDistillCandidateCount > 0 || !unreadDistillCandidateIds.isEmpty || !assetCandidates.isEmpty else { return }
        if !unreadDistillCandidateIds.isEmpty {
            highlightedFreshCandidateIds.formUnion(unreadDistillCandidateIds)
        } else if unreadDistillCandidateCount > 0 {
            let fallbackIds = assetCandidates.enumerated()
                .sorted { lhs, rhs in
                    if lhs.element.latestAt != rhs.element.latestAt {
                        return lhs.element.latestAt > rhs.element.latestAt
                    }
                    return lhs.offset < rhs.offset
                }
                .prefix(unreadDistillCandidateCount)
                .map(\.element.id)
            highlightedFreshCandidateIds.formUnion(fallbackIds)
        }
        unreadDistillCandidateCount = 0
        unreadDistillCandidateIds.removeAll()
        let candidateIds = assetCandidates.map(\.id)
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "distill_mark_seen",
                "count": "\(candidateIds.count)",
            ]
        )
        client.send(.distillMarkSeen(candidateIds: candidateIds))
    }

    public func clearHighlightedFreshCandidates() {
        guard !highlightedFreshCandidateIds.isEmpty else { return }
        highlightedFreshCandidateIds.removeAll()
    }

    public func requestOpenAutoCaptureFeed() {
        pendingOpenAutoCaptureFeed = true
        openAutoCaptureFeedNonce &+= 1
    }

    public func consumePendingOpenAutoCaptureFeed() -> Bool {
        guard pendingOpenAutoCaptureFeed else { return false }
        pendingOpenAutoCaptureFeed = false
        return true
    }

    public func keepLegacyAuditFinding(_ finding: LegacyAssetAuditFinding) {
        legacyAssetAuditFindings.removeAll {
            $0.assetId == finding.assetId && $0.code == finding.code
        }
        inFlightLegacyAuditIds.remove(finding.id)
        legacyAuditActionTimeoutTasks.removeValue(forKey: finding.id)?.cancel()
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "keep_legacy_audit_finding",
                "assetId": finding.assetId,
                "code": finding.code,
            ]
        )
        client.send(
            .legacyAuditAction(
                assetId: finding.assetId,
                code: finding.code,
                action: "keep",
                narrowPattern: nil
            )
        )
    }

    public func narrowLegacyAuditFinding(_ finding: LegacyAssetAuditFinding, narrowPattern: String) {
        let trimmedPattern = narrowPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPattern.isEmpty else { return }
        let findingId = finding.id
        guard !inFlightLegacyAuditIds.contains(findingId) else { return }
        inFlightLegacyAuditIds.insert(findingId)
        managedArtifactsFeedbackMessage = nil
        managedArtifactsFeedbackIsError = false
        legacyAuditActionTimeoutTasks[findingId]?.cancel()
        legacyAuditActionTimeoutTasks[findingId] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            guard !Task.isCancelled, let self, self.inFlightLegacyAuditIds.contains(findingId) else {
                return
            }
            self.inFlightLegacyAuditIds.remove(findingId)
            self.legacyAuditActionTimeoutTasks.removeValue(forKey: findingId)
            let message = "存量规则收窄响应超时，请稍后重试"
            self.managedArtifactsFeedbackMessage = message
            self.managedArtifactsFeedbackIsError = true
            self.showToast(message)
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "narrow_legacy_audit_finding",
                "assetId": finding.assetId,
                "code": finding.code,
            ]
        )
        client.send(
            .legacyAuditAction(
                assetId: finding.assetId,
                code: finding.code,
                action: "narrow",
                narrowPattern: narrowPattern
            )
        )
    }

    private func clearInFlightLegacyAuditActions() {
        for task in legacyAuditActionTimeoutTasks.values {
            task.cancel()
        }
        legacyAuditActionTimeoutTasks.removeAll()
        inFlightLegacyAuditIds.removeAll()
    }

    public func triggerDistillScanNow(includeSemanticJudge: Bool = false) {
        distillScanIncludedAi = includeSemanticJudge
        isDistillScanning = true
        distillScanTimeoutTask?.cancel()
        let timeoutNanoseconds: UInt64 = includeSemanticJudge ? 75_000_000_000 : 45_000_000_000
        distillScanTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: timeoutNanoseconds)
            guard !Task.isCancelled, let self else { return }
            self.isDistillScanning = false
            self.distillScanIncludedAi = false
            self.distillScanTimeoutTask = nil
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "trigger_distill_scan_now",
                "includeSemanticJudge": includeSemanticJudge ? "true" : "false",
            ]
        )
        client.send(.distillScanNow(includeSemanticJudge: includeSemanticJudge))
    }

    public func isNewlyEnabledDistilledAssetHighlighted(_ assetId: String) -> Bool {
        highlightedNewlyEnabledAssetIds.contains(assetId)
    }

    public func markDistilledAssetNewlyEnabled(_ assetId: String, includeTabBadge: Bool = true) {
        let trimmed = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        highlightedNewlyEnabledAssetIds.insert(trimmed)
        if includeTabBadge {
            unreadNewlyEnabledAssetIds.insert(trimmed)
        }
    }

    public func markNewlyEnabledDistilledTabViewed() {
        guard !unreadNewlyEnabledAssetIds.isEmpty else { return }
        unreadNewlyEnabledAssetIds.removeAll()
    }

    public func clearHighlightedNewlyEnabledAsset(_ assetId: String) {
        highlightedNewlyEnabledAssetIds.remove(assetId)
    }

    public func clearAllHighlightedNewlyEnabledAssets() {
        guard !highlightedNewlyEnabledAssetIds.isEmpty else { return }
        highlightedNewlyEnabledAssetIds.removeAll()
    }

    private func removeNewlyEnabledDistilledAsset(_ assetId: String) {
        unreadNewlyEnabledAssetIds.remove(assetId)
        highlightedNewlyEnabledAssetIds.remove(assetId)
    }

    public func disableDistilledAsset(assetId: String) {
        let trimmed = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard !inFlightDisableAssetIds.contains(trimmed) else { return }
        removeNewlyEnabledDistilledAsset(trimmed)
        inFlightDisableAssetIds.insert(trimmed)
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "distill_disable_asset",
                "assetId": trimmed,
            ]
        )
        client.send(.distillDisableAsset(assetId: trimmed))
    }

    public func evolveDistilledSkill(assetId: String, action: DistillSkillEvolutionAction) {
        let trimmed = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard !inFlightSkillEvolutionAssetIds.contains(trimmed) else { return }
        inFlightSkillEvolutionAssetIds.insert(trimmed)
        if action == .downgradeL1Rule {
            hasPendingDowngradeEvolution = true
        }
        skillEvolutionTimeoutTasks[trimmed]?.cancel()
        skillEvolutionTimeoutTasks[trimmed] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard !Task.isCancelled, let self, self.inFlightSkillEvolutionAssetIds.contains(trimmed) else {
                return
            }
            self.inFlightSkillEvolutionAssetIds.remove(trimmed)
            self.skillEvolutionTimeoutTasks.removeValue(forKey: trimmed)
            self.showToast("技能状态更新响应超时，请稍后重试")
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "distill_evolve_skill",
                "assetId": trimmed,
                "evolutionAction": action.rawValue,
            ]
        )
        client.send(.distillEvolveSkill(assetId: trimmed, action: action))
    }

    private func clearInFlightSkillEvolutionActions() {
        for task in skillEvolutionTimeoutTasks.values {
            task.cancel()
        }
        skillEvolutionTimeoutTasks.removeAll()
        inFlightSkillEvolutionAssetIds.removeAll()
    }

    public func promoteDistilledAssetToGlobal(assetId: String) {
        let trimmed = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard !inFlightPromoteGlobalAssetIds.contains(trimmed) else { return }
        inFlightPromoteGlobalAssetIds.insert(trimmed)
        promoteGlobalTimeoutTasks[trimmed]?.cancel()
        promoteGlobalTimeoutTasks[trimmed] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard !Task.isCancelled, let self, self.inFlightPromoteGlobalAssetIds.contains(trimmed) else {
                return
            }
            self.inFlightPromoteGlobalAssetIds.remove(trimmed)
            self.promoteGlobalTimeoutTasks.removeValue(forKey: trimmed)
            self.showToast("升级为全局规则响应超时，请稍后重试")
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "distill_promote_asset_global",
                "assetId": trimmed,
            ]
        )
        client.send(.distillPromoteAssetGlobal(assetId: trimmed))
    }

    private func clearInFlightPromoteGlobalActions() {
        for task in promoteGlobalTimeoutTasks.values {
            task.cancel()
        }
        promoteGlobalTimeoutTasks.removeAll()
        inFlightPromoteGlobalAssetIds.removeAll()
    }

    private func reconcileInFlightPromoteGlobalActions(with snapshot: DistilledObservabilitySnapshot) {
        guard !inFlightPromoteGlobalAssetIds.isEmpty else { return }
        let rulesById = Dictionary(
            snapshot.activeRules.map { ($0.assetId, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        for assetId in Array(inFlightPromoteGlobalAssetIds) {
            if let rule = rulesById[assetId], rule.scope != "global" {
                continue
            }
            inFlightPromoteGlobalAssetIds.remove(assetId)
            promoteGlobalTimeoutTasks.removeValue(forKey: assetId)?.cancel()
        }
    }

    public func demoteActiveAssetToProject(assetId: String) {
        let trimmed = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard !inFlightDemoteProjectAssetIds.contains(trimmed) else { return }
        inFlightDemoteProjectAssetIds.insert(trimmed)
        demoteProjectTimeoutTasks[trimmed]?.cancel()
        demoteProjectTimeoutTasks[trimmed] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard !Task.isCancelled, let self, self.inFlightDemoteProjectAssetIds.contains(trimmed) else {
                return
            }
            self.inFlightDemoteProjectAssetIds.remove(trimmed)
            self.demoteProjectTimeoutTasks.removeValue(forKey: trimmed)
            self.showToast("退回原项目响应超时，请稍后重试")
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "distill_demote_asset_project",
                "assetId": trimmed,
            ]
        )
        client.send(.distillDemoteAssetProject(assetId: trimmed))
    }

    private func clearInFlightDemoteProjectActions() {
        for task in demoteProjectTimeoutTasks.values {
            task.cancel()
        }
        demoteProjectTimeoutTasks.removeAll()
        inFlightDemoteProjectAssetIds.removeAll()
    }

    private func reconcileInFlightDemoteProjectActions(with snapshot: DistilledObservabilitySnapshot) {
        guard !inFlightDemoteProjectAssetIds.isEmpty else { return }
        let rulesById = Dictionary(
            snapshot.activeRules.map { ($0.assetId, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        for assetId in Array(inFlightDemoteProjectAssetIds) {
            if let rule = rulesById[assetId], rule.scope == "global" {
                continue
            }
            inFlightDemoteProjectAssetIds.remove(assetId)
            demoteProjectTimeoutTasks.removeValue(forKey: assetId)?.cancel()
        }
    }

    public func authorizeLlmAndRunDistill() {
        authorizeDistillFallbackTask?.cancel()
        authorizeDistillFallbackTask = nil
        pendingAuthorizeDistillRequestId = nil

        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "authorize_llm_and_run_distill"]
        )
        saveLlmConfig(["enabled": true])
        guard let targetRequestId = activeLlmSaveRequestId else { return }
        pendingAuthorizeDistillRequestId = targetRequestId
        showToast("已启用模型，正在分析历史记录…")

        authorizeDistillFallbackTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let self,
                  self.pendingAuthorizeDistillRequestId == targetRequestId else {
                return
            }
            self.pendingAuthorizeDistillRequestId = nil
            self.authorizeDistillFallbackTask = nil
            self.triggerDistillScanNow(includeSemanticJudge: true)
        }
    }

    func requestOpenSettings(
        tab: SettingsTab,
        dataSourcesSubtab: DataSourcesSubtab? = nil,
        workshopSubtab: HarnessWorkshopSubtab? = nil,
        rulesSubtab: ApprovalRulesSubtab? = nil,
        rulesCleanupFilter: RulesCleanupTopFilter? = nil,
        scrollTargetId: String? = nil,
        focusPlaybookId: String? = nil,
        expandRetrospective: Bool = false
    ) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "request_open_settings",
                "tab": tab.rawValue,
                "subtab": dataSourcesSubtab?.rawValue
                    ?? workshopSubtab?.rawValue
                    ?? rulesSubtab?.rawValue
                    ?? "",
            ]
        )
        if let dataSourcesSubtab {
            SettingsNavigationModel.requestPendingDataSourcesSubtab(dataSourcesSubtab)
        }
        if let workshopSubtab {
            SettingsNavigationModel.requestPendingWorkshopSubtab(workshopSubtab)
        }
        if let rulesSubtab {
            SettingsNavigationModel.requestPendingRulesSubtab(rulesSubtab)
        }
        if let rulesCleanupFilter {
            SettingsNavigationModel.requestPendingRulesCleanupFilter(rulesCleanupFilter)
        }
        if let scrollTargetId, !scrollTargetId.isEmpty {
            SettingsNavigationModel.requestPendingScrollTarget(scrollTargetId)
        }
        if expandRetrospective {
            pendingExpandRetrospectiveSection = true
            SettingsNavigationModel.requestPendingExpandRetrospective()
        }
        settingsOpenRequestNonce &+= 1
        let request = PendingSettingsOpenRequest(
            tab: tab,
            dataSourcesSubtab: dataSourcesSubtab,
            workshopSubtab: workshopSubtab,
            rulesSubtab: rulesSubtab,
            rulesCleanupFilter: rulesCleanupFilter,
            scrollTargetId: scrollTargetId,
            focusPlaybookId: focusPlaybookId,
            expandRetrospective: expandRetrospective,
            nonce: settingsOpenRequestNonce
        )
        pendingSettingsOpenRequest = request
        if let onOpenSettingsRequested {
            onOpenSettingsRequested(request)
        } else {
            SettingsWindowController.open(tab: tab, store: self)
        }
    }

    public func consumePendingExpandRetrospectiveSection() -> Bool {
        defer { pendingExpandRetrospectiveSection = false }
        return pendingExpandRetrospectiveSection
    }

    func consumePendingSettingsOpenRequest(nonce: Int) {
        if pendingSettingsOpenRequest?.nonce == nonce {
            pendingSettingsOpenRequest = nil
        }
    }

    func requestOpenPolicyRuleDraft(_ draft: PolicyRulePrefillDraft) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "request_open_policy_rule_draft",
                "ruleIdHint": draft.ruleIdHint ?? "",
            ]
        )
        SettingsNavigationModel.requestPendingPolicyRuleDraft(draft)
        SettingsWindowController.open(tab: .rulesAndAudit, store: self)
    }

    func requestOpenAiUsageAudit() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "request_open_ai_usage_audit"]
        )
        SettingsNavigationModel.requestPendingDataSourcesSubtab(.models)
        SettingsNavigationModel.requestPendingScrollTarget(SettingsNavigationModel.aiUsageAuditAnchorId)
        SettingsNavigationModel.requestPendingAiUsageAuditHighlight()
        SettingsWindowController.open(tab: .toolsAndRuntime, store: self)
    }

    func requestOpenContextPolicySettings() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "request_open_context_policy_settings"]
        )
        SettingsNavigationModel.requestPendingDataSourcesSubtab(.agents)
        SettingsNavigationModel.requestPendingScrollTarget(SettingsNavigationModel.contextPolicyAnchorId)
        SettingsNavigationModel.requestPendingContextPolicyHighlight()
        SettingsWindowController.open(tab: .toolsAndRuntime, store: self)
    }

    public func rescueRejectedCandidate(fingerprint: String) {
        let trimmed = fingerprint.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        rejectedAssetCandidates.removeAll { $0.fingerprint == trimmed }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "rescue_rejected_candidate",
                "fingerprint": trimmed,
            ]
        )
        client.send(.distillRescueRejected(fingerprint: trimmed))
    }

    public func dismissDistillMigrationNotice() {
        distillMigrationNotice = nil
        if let currentBudget = distillIdleBudgetStatus, currentBudget.manualDefaultMigratedNotice == true {
            distillIdleBudgetStatus = DistillIdleBudgetStatus(
                usedToday: currentBudget.usedToday,
                dailyLimit: currentBudget.dailyLimit,
                dateKey: currentBudget.dateKey,
                hasLlmConfigured: currentBudget.hasLlmConfigured,
                pendingSemanticCount: currentBudget.pendingSemanticCount,
                lastRunModel: currentBudget.lastRunModel,
                manualDefaultMigratedNotice: false
            )
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "dismiss_distill_migration_notice"]
        )
        client.send(.dismissMigrationNotice)
    }

    public func respondToLiveDistillPrompt(
        promptId: String,
        action: String,
        dismissReason: AssetDismissReason? = nil
    ) {
        let trimmedId = promptId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty else { return }
        let matchedPrompt = liveDistillPrompts.first(where: { $0.promptId == trimmedId })
        liveDistillPrompts.removeAll { $0.promptId == trimmedId }
        if action == "promote" {
            let resolvedAssetId = matchedPrompt?.atomId
                ?? (trimmedId.hasPrefix("live:") ? String(trimmedId.dropFirst("live:".count)) : trimmedId)
            markDistilledAssetNewlyEnabled(resolvedAssetId)
        }
        var traceData: [String: String] = [
            "action": "live_distill_action",
            "promptId": trimmedId,
            "decision": action,
        ]
        if let dismissReason {
            traceData["dismissReason"] = dismissReason.rawValue
        }
        AppTraceRecorder.shared.record("user_action", data: traceData)
        client.send(.liveDistillAction(promptId: trimmedId, action: action, dismissReason: dismissReason))
    }

    private static func isGlobalPrompt(_ prompt: LiveDistillPrompt) -> Bool {
        let scope = (prompt.draftScope ?? prompt.draft?.scope ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if scope == "global" {
            return true
        }
        if scope == "project" {
            return false
        }
        let name = prompt.projectName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return name == "global" || name.isEmpty
    }

    private static func normalizedPathForMatching(_ path: String) -> String {
        var normalized = path.trimmingCharacters(in: .whitespacesAndNewlines)
        while normalized.count > 1 && normalized.hasSuffix("/") {
            normalized.removeLast()
        }
        return normalized
    }

    // MARK: - 四源监听开关与 Hook 挂载控制

    public func setAgentSourceMonitoring(sourceId: String, enabled: Bool) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "set_agent_source_monitoring",
                "sourceId": sourceId,
                "enabled": enabled ? "true" : "false",
            ]
        )
        if let index = agentSources.firstIndex(where: { $0.id == sourceId }) {
            agentSources[index].monitoringEnabled = enabled
        }
        client.send(
            .sourceControl(
                SourceControlAction(
                    sourceId: sourceId,
                    op: .setMonitoring,
                    enabled: enabled
                )
            )
        )
    }

    private enum SourceInFlightKind {
        case hook
        case harnessPack
    }

    public func toggleAgentSourceHook(sourceId: String, install: Bool) {
        sendSourceControlToggle(
            sourceId: sourceId,
            op: install ? .installHook : .uninstallHook,
            kind: .hook,
            actionName: "toggle_agent_source_hook"
        )
    }

    public func dismissAgentSourceHookDrift(sourceId: String) {
        sendSourceControlToggle(
            sourceId: sourceId,
            op: .dismissHookDrift,
            kind: .hook,
            actionName: "dismiss_agent_source_hook_drift"
        )
    }

    public func toggleAgentSourceHarnessPack(sourceId: String, install: Bool) {
        sendSourceControlToggle(
            sourceId: sourceId,
            op: install ? .installHarnessPack : .uninstallHarnessPack,
            kind: .harnessPack,
            actionName: "toggle_agent_source_harness_pack"
        )
    }

    public static func hookCleanupKey(sourceId: String, hookName: String) -> String {
        "\(sourceId)::\(hookName)"
    }

    public func removeThirdPartyHook(sourceId: String, hookName: String, commands: [String]? = nil) {
        let trimmedName = hookName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return }

        let key = Self.hookCleanupKey(sourceId: sourceId, hookName: trimmedName)
        guard !inFlightHookCleanupKeys.contains(key) else { return }

        let cleanedCommands: [String]? = {
            guard let commands else { return nil }
            let filtered = commands
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            return filtered.isEmpty ? nil : filtered
        }()

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "remove_third_party_hook",
                "sourceId": sourceId,
                "hookName": trimmedName,
            ]
        )

        inFlightHookCleanupKeys.insert(key)
        inFlightHookCleanupTimeoutTasks[key]?.cancel()
        inFlightHookCleanupTimeoutTasks[key] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.inFlightHookCleanupKeys.remove(key)
            self.inFlightHookCleanupTimeoutTasks.removeValue(forKey: key)
        }

        client.send(
            .sourceControl(
                SourceControlAction(
                    sourceId: sourceId,
                    op: .removeThirdPartyHook,
                    hookName: trimmedName,
                    hookCommands: cleanedCommands
                )
            )
        )
    }

    // MARK: - 本地 Daemon 生命周期管理与批量 Hook 补齐

    public static func missingHookAgentSources(in sources: [AgentSourceStatus]) -> [AgentSourceStatus] {
        sources.filter { $0.detectedOnDisk && $0.hookSupported && !$0.hookInstalled }
    }

    public func refreshDaemonLifecycle() {
        daemonProbeTask?.cancel()
        daemonProbeTask = Task { @MainActor [weak self] in
            let probed = await Task.detached(priority: .utility) {
                DaemonLifecycleManager.probe()
            }.value
            guard !Task.isCancelled, let self else { return }
            self.daemonProbe = probed
        }
    }

    internal func scheduleColdStartDaemonAutoStart(
        delayNanoseconds: UInt64 = 1_200_000_000,
        probeProvider: @escaping @Sendable () -> DaemonInstallationProbe = { DaemonLifecycleManager.probe() },
        starter: (@MainActor () -> Void)? = nil
    ) {
        autoStartDaemonTask?.cancel()
        autoStartDaemonTask = nil
        guard !hasAttemptedAutoStartDaemon, !isConnected else { return }

        autoStartDaemonTask = Task { @MainActor [weak self] in
            if delayNanoseconds > 0 {
                try? await Task.sleep(nanoseconds: delayNanoseconds)
            }
            guard !Task.isCancelled,
                  let self,
                  self.isRunning,
                  !self.isConnected,
                  !self.hasAttemptedAutoStartDaemon,
                  !self.isDaemonActionInFlight else {
                return
            }

            self.hasAttemptedAutoStartDaemon = true
            let probed = await Task.detached(priority: .utility) {
                probeProvider()
            }.value

            guard !Task.isCancelled, self.isRunning, !self.isConnected else {
                return
            }

            self.daemonProbe = probed
            self.autoStartDaemonTask = nil
            if probed.canManageLocally {
                if let starter {
                    starter()
                } else {
                    self.startLocalDaemon()
                }
            }
        }
    }

    public func startLocalDaemon() {
        runDaemonLifecycleAction(reconnectOnSuccess: true) {
            await DaemonLifecycleManager.startDaemon()
        }
    }

    public func restartLocalDaemon() {
        runDaemonLifecycleAction(reconnectOnSuccess: true) {
            await DaemonLifecycleManager.restartDaemon()
        }
    }

    public func setLaunchAgentEnabled(_ enabled: Bool) {
        runDaemonLifecycleAction(reconnectOnSuccess: enabled) {
            await DaemonLifecycleManager.setLaunchAgentEnabled(enabled)
        }
    }

    private func runDaemonLifecycleAction(
        reconnectOnSuccess: Bool,
        operation: @escaping @Sendable () async -> DaemonActionResult
    ) {
        guard !isDaemonActionInFlight else { return }
        isDaemonActionInFlight = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.isDaemonActionInFlight = false }
            let result = await operation()
            let refreshed = await Task.detached(priority: .utility) {
                DaemonLifecycleManager.probe()
            }.value
            self.daemonProbe = refreshed
            self.lastDaemonActionNotice = result.message
            self.showToast(result.message)
            if result.ok && reconnectOnSuccess {
                self.client.reconnectOrPing()
                self.refreshSnapshot()
            }
        }
    }

    public func installMissingAgentHooks() {
        guard !isBatchHookInstallInFlight else { return }
        let targets = Self.missingHookAgentSources(in: agentSources)
        guard !targets.isEmpty else {
            showToast("所有已检测 Agent 的 Hook 均已就绪 ✓")
            return
        }

        isBatchHookInstallInFlight = true
        pendingBatchHookInstallSourceIds = Set(targets.map(\.id))
        batchHookInstallTimeoutTask?.cancel()
        batchHookInstallTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 3_500_000_000)
            guard !Task.isCancelled, let self else { return }
            self.pendingBatchHookInstallSourceIds.removeAll()
            self.isBatchHookInstallInFlight = false
            self.batchHookInstallTimeoutTask = nil
        }

        showToast("正在为 \(targets.count) 个 Agent 安装 Hook…")
        for source in targets {
            toggleAgentSourceHook(sourceId: source.id, install: true)
        }
    }

    private func sendSourceControlToggle(
        sourceId: String,
        op: SourceControlOp,
        kind: SourceInFlightKind,
        actionName: String
    ) {
        switch kind {
        case .hook:
            guard !inFlightSourceIds.contains(sourceId) else { return }
        case .harnessPack:
            guard !inFlightHarnessPackIds.contains(sourceId) else { return }
        }

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": actionName,
                "sourceId": sourceId,
                "op": op.rawValue,
            ]
        )

        switch kind {
        case .hook:
            inFlightSourceIds.insert(sourceId)
            inFlightSourceTimeoutTasks[sourceId]?.cancel()
            inFlightSourceTimeoutTasks[sourceId] = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard !Task.isCancelled, let self else { return }
                self.inFlightSourceIds.remove(sourceId)
                self.inFlightSourceTimeoutTasks.removeValue(forKey: sourceId)
            }
        case .harnessPack:
            inFlightHarnessPackIds.insert(sourceId)
            inFlightHarnessPackTimeoutTasks[sourceId]?.cancel()
            inFlightHarnessPackTimeoutTasks[sourceId] = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard !Task.isCancelled, let self else { return }
                self.inFlightHarnessPackIds.remove(sourceId)
                self.inFlightHarnessPackTimeoutTasks.removeValue(forKey: sourceId)
            }
        }

        client.send(
            .sourceControl(
                SourceControlAction(
                    sourceId: sourceId,
                    op: op
                )
            )
        )
    }

    public func applyAgentSourcesUpdate(
        _ sources: [AgentSourceStatus],
        lastResult: SourceControlResult? = nil
    ) {
        if !sources.isEmpty && agentSources != sources {
            agentSources = sources
        }
        if let lastResult {
            lastSourceControlResult = lastResult
            switch lastResult.op {
            case .installHarnessPack, .uninstallHarnessPack:
                inFlightHarnessPackIds.remove(lastResult.sourceId)
                inFlightHarnessPackTimeoutTasks.removeValue(forKey: lastResult.sourceId)?.cancel()
            case .setMonitoring, .installHook, .uninstallHook, .dismissHookDrift:
                inFlightSourceIds.remove(lastResult.sourceId)
                inFlightSourceTimeoutTasks.removeValue(forKey: lastResult.sourceId)?.cancel()
                if !pendingBatchHookInstallSourceIds.isEmpty {
                    pendingBatchHookInstallSourceIds.remove(lastResult.sourceId)
                    if pendingBatchHookInstallSourceIds.isEmpty {
                        isBatchHookInstallInFlight = false
                        batchHookInstallTimeoutTask?.cancel()
                        batchHookInstallTimeoutTask = nil
                    }
                }
            case .setHarnessPlaybook:
                clearInFlightPlaybooks(forSourceId: lastResult.sourceId)
                if let message = lastResult.message, !message.isEmpty {
                    harnessWorkshopFeedbackMessage = message
                }
                if !lastResult.ok, activeBatchPlaybookKey?.hasPrefix("\(lastResult.sourceId):") == true {
                    batchHadError = true
                    if let message = lastResult.message, !message.isEmpty {
                        batchLastErrorMessage = message
                    }
                    activeBatchPlaybookKey = nil
                    dispatchNextBatchPlaybook()
                }
            case .promoteHarnessPackTop:
                let prefix = "\(lastResult.sourceId):"
                let matchedKeys = inFlightPlaybookKeys.filter { $0.hasPrefix(prefix) && $0.hasSuffix(":promote") }
                for key in matchedKeys {
                    inFlightPlaybookKeys.remove(key)
                    inFlightPlaybookTimeoutTasks.removeValue(forKey: key)?.cancel()
                }
                if !lastResult.ok {
                    harnessWorkshopFeedbackMessage = lastResult.message ?? "置顶规则失败"
                } else if let message = lastResult.message, !message.isEmpty {
                    harnessWorkshopFeedbackMessage = message
                }
            case .removeThirdPartyHook:
                let prefix = "\(lastResult.sourceId)::"
                for key in inFlightHookCleanupKeys where key.hasPrefix(prefix) {
                    inFlightHookCleanupKeys.remove(key)
                    inFlightHookCleanupTimeoutTasks.removeValue(forKey: key)?.cancel()
                }
                for key in Array(inFlightHookCleanupTimeoutTasks.keys) where key.hasPrefix(prefix) {
                    inFlightHookCleanupTimeoutTasks.removeValue(forKey: key)?.cancel()
                }
            }
            if let message = lastResult.message, !message.isEmpty {
                showToast(message)
            }
        } else {
            clearInFlightSources()
        }
    }

    // MARK: - 能效工坊（Harness Workshop）与焦点同步

    public func refreshHarnessWorkshop(days: Int? = nil) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "refresh_harness_workshop",
                "days": days.map(String.init) ?? "default",
            ]
        )
        harnessWorkshopFeedbackMessage = nil
        if isConnected {
            if let current = harnessWorkshop {
                harnessWorkshop = HarnessWorkshopSnapshot(
                    status: .analyzing,
                    days: days ?? current.days,
                    minSamples: current.minSamples,
                    lastAnalyzedAt: current.lastAnalyzedAt,
                    durationMs: current.durationMs,
                    scannedSessions: current.scannedSessions,
                    totalEpisodes: current.totalEpisodes,
                    mutatingEpisodes: current.mutatingEpisodes,
                    scaleCounts: current.scaleCounts,
                    playbooks: current.playbooks,
                    matrix: current.matrix,
                    insights: current.insights,
                    errorMessage: nil
                )
            } else {
                harnessWorkshop = HarnessWorkshopSnapshot(
                    status: .analyzing,
                    days: days ?? 14,
                    minSamples: 5
                )
            }
        }
        client.send(.harnessWorkshopRefresh(days: days))
    }

    public func applyHarnessPlaybooksBatch(_ targets: [HarnessPlaybookBatchTarget]) {
        guard !isBatchApplyingPlaybooks else { return }

        var seenKeys: Set<String> = []
        var filtered: [HarnessPlaybookBatchTarget] = []
        for target in targets {
            let key = "\(target.sourceId):\(target.playbookId)"
            guard !inFlightPlaybookKeys.contains(key), seenKeys.insert(key).inserted else {
                continue
            }
            filtered.append(target)
        }
        guard !filtered.isEmpty else { return }

        isBatchApplyingPlaybooks = true
        batchPlaybookTotalCount = filtered.count
        batchPlaybookCompletedCount = 0
        pendingPlaybookBatchQueue = filtered
        activeBatchPlaybookKey = nil
        batchHadError = false
        batchLastErrorMessage = nil
        harnessWorkshopFeedbackMessage = nil

        dispatchNextBatchPlaybook()
    }

    private func dispatchNextBatchPlaybook() {
        if pendingPlaybookBatchQueue.isEmpty {
            isBatchApplyingPlaybooks = false
            activeBatchPlaybookKey = nil
            if batchHadError {
                if harnessWorkshopFeedbackMessage == nil {
                    harnessWorkshopFeedbackMessage = batchLastErrorMessage
                }
            } else if batchPlaybookCompletedCount > 0 {
                harnessWorkshopFeedbackMessage = "已一键开启 \(batchPlaybookCompletedCount) 项推荐策略"
            }
            return
        }

        let next = pendingPlaybookBatchQueue.removeFirst()
        activeBatchPlaybookKey = "\(next.sourceId):\(next.playbookId)"
        setHarnessPlaybook(
            sourceId: next.sourceId,
            playbookId: next.playbookId,
            enabled: next.enabled
        )
    }

    public func setHarnessPlaybook(sourceId: String, playbookId: String, enabled: Bool) {
        let key = "\(sourceId):\(playbookId)"
        guard !inFlightPlaybookKeys.contains(key) else { return }

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "set_harness_playbook",
                "sourceId": sourceId,
                "playbookId": playbookId,
                "enabled": enabled ? "true" : "false",
            ]
        )

        harnessWorkshopFeedbackMessage = nil
        inFlightPlaybookKeys.insert(key)
        inFlightPlaybookTimeoutTasks[key]?.cancel()
        inFlightPlaybookTimeoutTasks[key] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.inFlightPlaybookKeys.remove(key)
            self.inFlightPlaybookTimeoutTasks.removeValue(forKey: key)
            if self.activeBatchPlaybookKey == key {
                self.batchHadError = true
                if self.batchLastErrorMessage == nil {
                    self.batchLastErrorMessage = "策略应用超时，请稍后重试"
                }
                self.activeBatchPlaybookKey = nil
                self.dispatchNextBatchPlaybook()
            }
        }

        client.send(
            .sourceControl(
                SourceControlAction(
                    sourceId: sourceId,
                    op: .setHarnessPlaybook,
                    enabled: enabled,
                    playbookId: playbookId
                )
            )
        )
    }

    public func promoteHarnessPackToTop(sourceId: String, playbookId: String? = nil) {
        let key = "\(sourceId):\(playbookId ?? "pack"):promote"
        guard !inFlightPlaybookKeys.contains(key) else { return }

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "promote_harness_pack_top",
                "sourceId": sourceId,
                "playbookId": playbookId ?? "",
            ]
        )

        harnessWorkshopFeedbackMessage = nil
        inFlightPlaybookKeys.insert(key)
        inFlightPlaybookTimeoutTasks[key]?.cancel()
        inFlightPlaybookTimeoutTasks[key] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.inFlightPlaybookKeys.remove(key)
            self.inFlightPlaybookTimeoutTasks.removeValue(forKey: key)
        }

        client.send(
            .sourceControl(
                SourceControlAction(
                    sourceId: sourceId,
                    op: .promoteHarnessPackTop,
                    playbookId: playbookId
                )
            )
        )
    }

    public func applyHarnessWorkshopUpdate(_ workshop: HarnessWorkshopSnapshot) {
        let hadPendingPlaybook = !inFlightPlaybookKeys.isEmpty
        let completedActiveBatch = activeBatchPlaybookKey != nil
        harnessWorkshop = workshop
        clearInFlightPlaybooks()
        if let err = workshop.errorMessage, !err.isEmpty {
            harnessWorkshopFeedbackMessage = err
            if completedActiveBatch {
                batchHadError = true
                batchLastErrorMessage = err
                activeBatchPlaybookKey = nil
                dispatchNextBatchPlaybook()
            }
        } else if completedActiveBatch {
            batchPlaybookCompletedCount += 1
            activeBatchPlaybookKey = nil
            dispatchNextBatchPlaybook()
        } else if hadPendingPlaybook, workshop.status == .ready, harnessWorkshopFeedbackMessage == nil {
            harnessWorkshopFeedbackMessage = "策略已更新"
        }
    }

    public func refreshCostAudit(days: Int = 7, sync: Bool = false) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "refresh_cost_audit",
                "days": String(days),
                "sync": sync ? "true" : "false",
            ]
        )
        if isConnected {
            if let current = costAudit {
                costAudit = CostAuditSnapshot(
                    status: .analyzing,
                    days: days,
                    updatedAt: current.updatedAt,
                    totals: current.totals,
                    byAgent: current.byAgent,
                    behaviorInsights: current.behaviorInsights,
                    topTasks: current.topTasks,
                    errorMessage: nil,
                    guardrailScorecard: current.guardrailScorecard,
                    guardrailOpportunities: current.guardrailOpportunities
                )
            } else {
                costAudit = CostAuditSnapshot(status: .analyzing, days: days)
            }
        }
        client.send(.costAuditRefresh(days: days, sync: sync))
    }

    // MARK: - 统一外部模型配置（AI 与模型）

    public func refreshLlmConfig() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "refresh_llm_config"]
        )
        client.send(.llmConfigRefresh)
    }

    public func refreshLlmUsageAudit(limit: Int = 80) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "refresh_llm_usage_audit", "limit": "\(limit)"]
        )
        isLoadingLlmUsageAudit = true
        llmUsageAuditTimeoutTask?.cancel()
        llmUsageAuditTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.isLoadingLlmUsageAudit = false
            self.llmUsageAuditTimeoutTask = nil
        }
        client.send(.llmUsageAuditGet(limit: limit))
    }

    public func saveLlmConfig(_ payload: [String: Any]) {
        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "save_llm_config", "requestId": requestId]
        )

        activeLlmSaveRequestId = requestId
        isLlmConfigSaving = true
        lastLlmSaveFeedback = nil
        llmSaveTimeoutTask?.cancel()
        llmSaveTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled, let self, self.activeLlmSaveRequestId == requestId else { return }
            self.activeLlmSaveRequestId = nil
            self.llmSaveTimeoutTask = nil
            self.isLlmConfigSaving = false
            self.lastLlmSaveFeedback = (false, "保存超时，请确认后台服务正在运行")
        }

        let jsonConfig = payload.mapValues { IpcJsonValue.from($0) }
        client.send(.llmConfigSave(requestId: requestId, config: jsonConfig))
    }

    public func testLlmConfig(_ target: [String: Any], targetKey: String) {
        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "test_llm_config",
                "requestId": requestId,
                "targetKey": targetKey,
            ]
        )

        activeLlmTestRequestId = requestId
        isLlmConfigTesting = true
        testingLlmTargetKey = targetKey
        lastLlmTestResult = nil
        llmTestTimeoutTask?.cancel()
        llmTestTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            guard !Task.isCancelled, let self, self.activeLlmTestRequestId == requestId else { return }
            self.activeLlmTestRequestId = nil
            self.llmTestTimeoutTask = nil
            self.isLlmConfigTesting = false
            self.lastLlmTestResult = LlmConnectivityTestResult(
                ok: false,
                latencyMs: 0,
                errorMessage: "连通性测试超时，请检查本地网络或模型端点响应"
            )
        }

        let jsonTarget = target.mapValues { IpcJsonValue.from($0) }
        client.send(.llmConfigTest(requestId: requestId, target: jsonTarget))
    }

    public func clearLlmFeedback() {
        lastLlmSaveFeedback = nil
        lastLlmTestResult = nil
        if !isLlmConfigTesting {
            testingLlmTargetKey = nil
        }
    }

    private func clearInFlightLlmRequests() {
        llmSaveTimeoutTask?.cancel()
        llmSaveTimeoutTask = nil
        llmTestTimeoutTask?.cancel()
        llmTestTimeoutTask = nil
        llmUsageAuditTimeoutTask?.cancel()
        llmUsageAuditTimeoutTask = nil
        authorizeDistillFallbackTask?.cancel()
        authorizeDistillFallbackTask = nil
        pendingAuthorizeDistillRequestId = nil
        activeLlmSaveRequestId = nil
        activeLlmTestRequestId = nil
        isLlmConfigSaving = false
        isLlmConfigTesting = false
        isLoadingLlmUsageAudit = false
    }

    // MARK: - 托管与卸载（Managed Artifacts）

    public func refreshManagedArtifacts() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "refresh_managed_artifacts"]
        )
        isManagedArtifactsRefreshing = true
        managedArtifactsRefreshTimeoutTask?.cancel()
        managedArtifactsRefreshTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.isManagedArtifactsRefreshing = false
            self.managedArtifactsRefreshTimeoutTask = nil
        }
        client.send(.managedArtifactsRefresh)
    }

    public func uninstallManagedArtifact(id: String) {
        guard inFlightManagedArtifactAction == nil else { return }
        let actionKey = "item:\(id)"
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "uninstall_managed_artifact", "artifactId": id]
        )
        inFlightManagedArtifactAction = actionKey
        managedArtifactsFeedbackMessage = nil
        managedArtifactsFeedbackIsError = false
        scheduleManagedArtifactsActionTimeout(for: actionKey)
        client.send(.managedArtifactsUninstall(artifactId: id, category: nil, mode: nil))
    }

    public func uninstallManagedArtifacts(category: ManagedArtifactCategory) {
        guard inFlightManagedArtifactAction == nil else { return }
        let actionKey = "category:\(category.rawValue)"
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "uninstall_managed_artifacts_category", "category": category.rawValue]
        )
        inFlightManagedArtifactAction = actionKey
        managedArtifactsFeedbackMessage = nil
        managedArtifactsFeedbackIsError = false
        scheduleManagedArtifactsActionTimeout(for: actionKey)
        client.send(.managedArtifactsUninstall(artifactId: nil, category: category, mode: nil))
    }

    public func uninstallAllManagedArtifacts(mode: ArtifactUninstallMode = .externalOnly) {
        guard inFlightManagedArtifactAction == nil else { return }
        let actionKey = "all:\(mode.rawValue)"
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "uninstall_all_managed_artifacts", "mode": mode.rawValue]
        )
        inFlightManagedArtifactAction = actionKey
        managedArtifactsFeedbackMessage = nil
        managedArtifactsFeedbackIsError = false
        scheduleManagedArtifactsActionTimeout(for: actionKey)
        client.send(.managedArtifactsUninstall(artifactId: nil, category: nil, mode: mode))
    }

    public func migrateLegacyManagedArtifacts() {
        guard inFlightManagedArtifactAction == nil else { return }
        let actionKey = "migrate"
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "migrate_legacy_managed_artifacts"]
        )
        inFlightManagedArtifactAction = actionKey
        managedArtifactsFeedbackMessage = nil
        managedArtifactsFeedbackIsError = false
        scheduleManagedArtifactsActionTimeout(for: actionKey)
        client.send(.managedArtifactsMigrate)
    }

    public func applyManagedArtifactsUpdate(
        _ snapshot: ManagedArtifactsSnapshot,
        message: String? = nil,
        ok: Bool? = nil
    ) {
        managedArtifacts = snapshot
        isManagedArtifactsRefreshing = false
        managedArtifactsRefreshTimeoutTask?.cancel()
        managedArtifactsRefreshTimeoutTask = nil
        inFlightManagedArtifactAction = nil
        managedArtifactsActionTimeoutTask?.cancel()
        managedArtifactsActionTimeoutTask = nil
        clearInFlightLegacyAuditActions()

        if let message, !message.isEmpty {
            managedArtifactsFeedbackMessage = message
            managedArtifactsFeedbackIsError = (ok == false)
        } else if let ok {
            managedArtifactsFeedbackIsError = !ok
        }
    }

    private func scheduleManagedArtifactsActionTimeout(for actionKey: String) {
        managedArtifactsActionTimeoutTask?.cancel()
        managedArtifactsActionTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self, self.inFlightManagedArtifactAction == actionKey else {
                return
            }
            self.inFlightManagedArtifactAction = nil
            self.managedArtifactsActionTimeoutTask = nil
            self.managedArtifactsFeedbackMessage = "托管操作响应超时，请稍后重试"
            self.managedArtifactsFeedbackIsError = true
        }
    }

    // MARK: - 离桌值守与远程/本地通知（Phase 7A）

    public func refreshRemoteNotifyConfig() {
        client.send(.notifyConfigGet(requestId: UUID().uuidString))
    }

    public func saveRemoteNotifyConfig(_ config: RemoteNotifyConfig) {
        let requestId = UUID().uuidString
        activeNotifyRequestId = requestId
        activeNotifyRequestIsUpdate = true
        notifyActionBusy = true
        notifyFeedbackMessage = nil
        notifyFeedbackIsError = false
        if config.macosLocalNotificationsEnabled {
            localNotificationManager.requestAuthorizationIfNeeded()
        }
        scheduleNotifyActionTimeout(
            for: requestId,
            timeoutSeconds: 15,
            timeoutMessage: "保存通知配置超时，请确认后台服务正在运行"
        )
        client.send(.notifyConfigUpdate(requestId: requestId, config: config))
    }

    public func sendTestNotification(channelId: String? = nil) {
        let requestId = UUID().uuidString
        activeNotifyRequestId = requestId
        activeNotifyRequestIsUpdate = false
        notifyActionBusy = true
        notifyFeedbackMessage = nil
        notifyFeedbackIsError = false
        scheduleNotifyActionTimeout(
            for: requestId,
            timeoutSeconds: 20,
            timeoutMessage: "发送测试通知超时，请检查网络或通道配置"
        )
        client.send(.notifyTest(requestId: requestId, channelId: channelId))
    }

    public func handleLocalNotificationActivated(
        workspaceId: String?,
        cwd: String?,
        sessionId: String? = nil,
        requestId: String? = nil
    ) {
        let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSessionId = (trimmedSessionId?.isEmpty == false) ? trimmedSessionId : nil
        let trimmedRequestId = requestId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedRequestId = (trimmedRequestId?.isEmpty == false) ? trimmedRequestId : nil

        let matchedInteraction = resolvedRequestId.flatMap { reqId in
            pendingInteractions.first(where: { $0.requestId == reqId })
        }

        let matchedWorkspace: WorkspaceSummary? = {
            if let workspaceId, !workspaceId.isEmpty,
               let ws = workspaces.first(where: { $0.id == workspaceId }) {
                return ws
            }
            if let cwd, !cwd.isEmpty,
               let ws = workspaces.first(where: { $0.cwd == cwd }) {
                return ws
            }
            if let resolvedSessionId,
               let ws = workspaces.first(where: { ws in
                   ws.primarySessionId == resolvedSessionId
                       || ws.waves.contains(where: {
                           $0.primarySessionId == resolvedSessionId
                               || $0.workers.contains(where: { $0.sessionId == resolvedSessionId })
                       })
               }) {
                return ws
            }
            if let interactionCwd = matchedInteraction?.cwd, !interactionCwd.isEmpty {
                return workspaces.first(where: { $0.cwd == interactionCwd })
            }
            return nil
        }()

        if let matchedWorkspace {
            selectWorkspace(matchedWorkspace.id)
        }
        if drawerMode != .runtime {
            drawerMode = .runtime
        }
        dismissTransientAlertBanner()
        lastAutoExpandAt = Date()

        // 点击通知优先直接跳转到对应宿主窗口与 Panel；如为待处理审批则同时展开灵动岛。
        var jumpedToHostPanel = false
        if !Self.isRunningUnderXCTest {
            if let interaction = matchedInteraction {
                let candidateIds = interaction.sessionId.isEmpty ? [] : [interaction.sessionId]
                activateSessionPanel(
                    sessionIds: candidateIds,
                    projectName: interaction.displayProjectName,
                    cwd: interaction.cwd,
                    agentType: interaction.agentType,
                    terminal: interaction.terminal
                )
                jumpedToHostPanel = true
            } else if let resolvedSessionId,
                      let session = sessions.first(where: { $0.sessionId == resolvedSessionId }) {
                let targetCwd = !session.cwd.isEmpty
                    ? session.cwd
                    : (matchedWorkspace?.cwd ?? cwd ?? "")
                activateSessionPanel(
                    sessionIds: [session.sessionId],
                    projectName: matchedWorkspace?.projectName ?? session.projectName,
                    cwd: targetCwd,
                    agentType: session.agentType,
                    terminal: session.terminal
                )
                jumpedToHostPanel = true
            } else if let ws = matchedWorkspace {
                let targetWave = resolvedSessionId.flatMap { sid in
                    ws.waves.first(where: {
                        $0.primarySessionId == sid
                            || $0.workers.contains(where: { $0.sessionId == sid })
                    })
                }
                    ?? ws.waves.first(where: \.isRunning)
                    ?? ws.waves.max(by: { ($0.endedAt ?? $0.startedAt) < ($1.endedAt ?? $1.startedAt) })
                if let targetWave {
                    activateWavePanel(targetWave, workspace: ws)
                    jumpedToHostPanel = true
                } else {
                    let relatedSessions = sessions.filter { s in
                        (!ws.primarySessionId.isEmpty && s.sessionId == ws.primarySessionId)
                            || (!ws.cwd.isEmpty && s.cwd == ws.cwd)
                    }
                    let bestSession = relatedSessions.first(where: { $0.liveState.isBusy })
                        ?? relatedSessions.max(by: { $0.lastActivityAt < $1.lastActivityAt })
                    let candidateIds = [resolvedSessionId, bestSession?.sessionId, ws.primarySessionId]
                        .compactMap { $0 }
                        .filter { !$0.isEmpty }
                    activateSessionPanel(
                        sessionIds: candidateIds,
                        projectName: ws.projectName,
                        cwd: ws.cwd,
                        agentType: bestSession?.agentType ?? ws.agentTypes.first ?? "antigravity",
                        terminal: bestSession?.terminal
                    )
                    jumpedToHostPanel = true
                }
            }
        }

        if !isExpanded && (Self.isRunningUnderXCTest || matchedInteraction != nil || !jumpedToHostPanel) {
            setExpanded(true, autoFocusActiveWorkspace: false)
        }
        onNotificationActivated?()
    }

    private func scheduleNotifyActionTimeout(
        for requestId: String,
        timeoutSeconds: UInt64,
        timeoutMessage: String
    ) {
        notifyActionTimeoutTask?.cancel()
        notifyActionTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: timeoutSeconds * 1_000_000_000)
            guard !Task.isCancelled, let self, self.activeNotifyRequestId == requestId else { return }
            self.activeNotifyRequestId = nil
            self.activeNotifyRequestIsUpdate = false
            self.notifyActionTimeoutTask = nil
            self.notifyActionBusy = false
            self.notifyFeedbackMessage = timeoutMessage
            self.notifyFeedbackIsError = true
        }
    }

    private func clearInFlightNotifyRequests() {
        notifyActionTimeoutTask?.cancel()
        notifyActionTimeoutTask = nil
        activeNotifyRequestId = nil
        activeNotifyRequestIsUpdate = false
        notifyActionBusy = false
    }

    private func startPresenceTimer() {
        presenceTimerTask?.cancel()
        presenceTimerTask = Task { @MainActor [weak self] in
            while let self, !Task.isCancelled, self.isRunning {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                guard !Task.isCancelled, self.isRunning else { break }
                self.pushPresenceHeartbeat()
            }
        }
    }

    internal func pushPresenceHeartbeat(now: Date = Date()) {
        let sceneState = sceneMonitor.state
        let idleSeconds = max(0, idleSecondsProvider())
        let presenceState = SceneMuteMonitor.computePresenceState(
            screenLocked: sceneState.screenLocked,
            displaysAsleep: sceneState.displaysAsleep,
            screensaverRunning: sceneState.screensaverRunning,
            idleSeconds: idleSeconds,
            awayThresholdSec: Double(remoteNotifyConfig.awayIdleThresholdSec)
        )
        pushClientFocusState(force: presenceState != "active", now: now)
    }

    public func pushClientFocusState(force: Bool = false, now: Date = Date()) {
        let sceneState = sceneMonitor.state
        let idleSeconds = max(0, idleSecondsProvider())
        let presenceState = SceneMuteMonitor.computePresenceState(
            screenLocked: sceneState.screenLocked,
            displaysAsleep: sceneState.displaysAsleep,
            screensaverRunning: sceneState.screensaverRunning,
            idleSeconds: idleSeconds,
            awayThresholdSec: Double(remoteNotifyConfig.awayIdleThresholdSec)
        )
        if currentPresenceState != presenceState {
            currentPresenceState = presenceState
        }

        guard isConnected else { return }
        let frontmost = NSWorkspace.shared.frontmostApplication
        let bundleId = frontmostAppOverrideForTesting?.bundleId ?? frontmost?.bundleIdentifier
        let appName = frontmostAppOverrideForTesting?.appName ?? frontmost?.localizedName
        let pid = frontmostAppOverrideForTesting == nil ? frontmost.map { Int($0.processIdentifier) } : nil
        let sortedMounted = allMountedAntigravitySessionIds.sorted()
        let modeRaw = foregroundDeferralMode.rawValue
        let signature = "\(bundleId ?? "")|\(appName ?? "")|\(pid.map(String.init) ?? "")|\(sortedMounted.joined(separator: ","))|\(modeRaw)|\(sceneState.screenLocked)|\(sceneState.displaysAsleep)|\(sceneState.screensaverRunning)|\(presenceState)"
        // 即使签名不变、用户持续活跃在同窗口内，每 >= 60s 仍须发一次保活心跳，
        // 防止 daemon 超过 CLIENT_FOCUS_MAX_AGE_MS（10 分钟）后将 clientFocusState 当作过期清空。
        let keepaliveDue = lastSentFocusAt.map {
            now.timeIntervalSince($0) >= Self.focusKeepaliveIntervalSeconds
        } ?? true
        if !force, !keepaliveDue, lastSentFocusSignature == signature {
            return
        }
        lastSentFocusSignature = signature
        lastSentFocusAt = now
        let state = ClientFocusState(
            frontmostBundleId: bundleId,
            frontmostAppName: appName,
            frontmostPid: pid,
            mountedAntigravitySessionIds: sortedMounted,
            deferralMode: modeRaw,
            updatedAt: now.timeIntervalSince1970 * 1000,
            isScreenLocked: sceneState.screenLocked,
            isDisplaysAsleep: sceneState.displaysAsleep,
            isScreensaverRunning: sceneState.screensaverRunning,
            idleSeconds: idleSeconds,
            presenceState: presenceState
        )
        client.send(.clientFocusState(state))
    }

    public func pushWorkspaceDisplayConfig(force: Bool = false) {
        guard isConnected else { return }
        let retention = completedTabRetentionPreset.rawValue
        let maxTabs = maxWorkspaceTabsPreset.rawValue
        let sortedPinnedIds = pinnedWorkspaceIds.sorted()
        let signature = "\(retention)|\(maxTabs)|\(sortedPinnedIds.joined(separator: "\n"))"
        if !force, lastSentWorkspaceDisplayConfigSignature == signature {
            return
        }
        lastSentWorkspaceDisplayConfigSignature = signature
        client.sendWorkspaceDisplayConfig(
            idleRetentionMinutes: retention,
            maxWorkspaces: maxTabs,
            pinnedWorkspaceIds: sortedPinnedIds
        )
    }

    public func pushRuntimeGuardrailConfig(force: Bool = false) {
        guard isConnected else { return }
        let hintsEnabled = runtimeGuardrailHintsEnabled
        let dangerousGuardEnabled = dangerousCommandGuardEnabled
        let gitPushReleaseGuardEnabled = gitPushAndReleaseGuardEnabled
        let headlessGuardEnabled = headlessGitGuardEnabled
        let agyQuestionReplyEnabled = agyIslandQuestionReplyEnabled
        let interactiveHangEnabled = preventInteractiveHangEnabled
        let runawayCommandEnabled = preventRunawayCommandEnabled
        let secretGuard = secretGuardEnabled
        let coldCacheEnabled = coldCacheAlertEnabled
        let keepaliveEnabled = cacheKeepaliveEnabled
        let keepaliveMaxPings = cacheKeepaliveMaxPings
        let keepalivePauseOnBattery = cacheKeepalivePauseOnBattery
        let ruleModesDict = immuneRuleModes.toWireDictionary()
        let autonomyRaw = steeringAutonomyMode.rawValue
        let ruleModesSignature = "\(immuneRuleModes.shadowLoopBreaker.rawValue),\(immuneRuleModes.shadowUnverifiedStop.rawValue),\(immuneRuleModes.shadowEvidenceTamper.rawValue),\(immuneRuleModes.shadowChecklistIncomplete.rawValue),\(immuneRuleModes.shadowCodeRedlineStop.rawValue),\(autonomyRaw)"
        let trustedSignature = trustedProjects.joined(separator: "\u{0}")
        let dangerousExcludeSignature = dangerousCommandExcludeProjects.joined(separator: "\u{0}")
        let gitPushExcludeSignature = gitPushAndReleaseExcludeProjects.joined(separator: "\u{0}")
        let signature = "\(hintsEnabled)|\(dangerousGuardEnabled)|\(gitPushReleaseGuardEnabled)|\(headlessGuardEnabled)|\(interactiveHangEnabled)|\(runawayCommandEnabled)|\(secretGuard)|\(coldCacheEnabled)|\(keepaliveEnabled)|\(keepaliveMaxPings)|\(keepalivePauseOnBattery)|\(agyQuestionReplyEnabled)|\(ruleModesSignature)|\(trustedSignature)|\(dangerousExcludeSignature)|\(gitPushExcludeSignature)"
        if !force, lastSentRuntimeGuardrailConfigSignature == signature {
            return
        }
        lastSentRuntimeGuardrailConfigSignature = signature
        client.send(
            .runtimeGuardrailConfig(
                enabled: hintsEnabled,
                dangerousCommandGuardEnabled: dangerousGuardEnabled,
                gitPushAndReleaseGuardEnabled: gitPushReleaseGuardEnabled,
                headlessGitGuardEnabled: headlessGuardEnabled,
                preventRunawayCommandEnabled: runawayCommandEnabled,
                preventInteractiveHangEnabled: interactiveHangEnabled,
                secretGuardEnabled: secretGuard,
                coldCacheAlertEnabled: coldCacheEnabled,
                cacheKeepaliveEnabled: keepaliveEnabled,
                cacheKeepaliveMaxPings: keepaliveMaxPings,
                cacheKeepalivePauseOnBattery: keepalivePauseOnBattery,
                agyIslandQuestionReplyEnabled: agyQuestionReplyEnabled,
                immuneRuleModes: ruleModesDict,
                steeringAutonomyMode: autonomyRaw,
                trustedProjects: trustedProjects,
                dangerousCommandExcludeProjects: dangerousCommandExcludeProjects,
                gitPushAndReleaseExcludeProjects: gitPushAndReleaseExcludeProjects
            )
        )
    }

    /// 归一化项目白名单 / 排除路径（去首尾空白、统一去尾斜杠并保序去重，与 `VigilRuleExcludeProjectsPicker` 对齐）。
    public static func normalizeGuardProjectPaths(_ paths: [String]) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for raw in paths {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let normalized: String
            if trimmed.hasPrefix("~/") {
                var stripped = trimmed
                while stripped.count > 1 && stripped.hasSuffix("/") {
                    stripped.removeLast()
                }
                normalized = stripped == "~/" ? "~" : stripped
            } else {
                normalized = CodeAndContractPolicyValidator.normalizedProjectPath(trimmed)
            }
            guard !normalized.isEmpty, seen.insert(normalized).inserted else { continue }
            result.append(normalized)
        }
        return result
    }

    /// 纯静态解析 `guard-config.json` 中的布尔字段；文件不存在、缺少该 key 或值非布尔时返回 `nil`。
    public static func readGuardBoolField(from fileURL: URL?, key: String) -> Bool? {
        guard let fileURL,
              let data = try? Data(contentsOf: fileURL),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let raw = root[key] else {
            return nil
        }
        if let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
            return number.boolValue
        }
        return nil
    }

    /// 纯静态解析 `guard-config.json` 中的项目路径数组；文件不存在或缺少该 key 时返回 `nil`。
    public static func readGuardProjectPaths(from fileURL: URL?, key: String) -> [String]? {
        guard let fileURL,
              let data = try? Data(contentsOf: fileURL),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawArray = root[key] as? [Any] else {
            return nil
        }
        let strings = rawArray.compactMap { $0 as? String }
        return normalizeGuardProjectPaths(strings)
    }

    /// 纯静态解析 `guard-config.json` 中的 `immuneRuleModes`（测试隔离友好，不触发真实宿主磁盘访问）。
    public static func readImmuneRuleModes(from fileURL: URL?) -> ImmuneRuleModeMapDTO {
        guard let fileURL,
              let data = try? Data(contentsOf: fileURL),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .default
        }
        let runawayEnabled = root["preventRunawayCommandEnabled"] as? Bool
        let defaultLoopBreaker: ImmuneRuleExecutionMode = (runawayEnabled == false) ? .shadow : .softBlock

        guard let modesObj = root["immuneRuleModes"] as? [String: Any] else {
            return ImmuneRuleModeMapDTO(
                shadowLoopBreaker: defaultLoopBreaker,
                shadowUnverifiedStop: .shadow,
                shadowEvidenceTamper: .softBlock,
                shadowChecklistIncomplete: .shadow,
                shadowCodeRedlineStop: .shadow
            )
        }

        func parseMode(_ key: String, fallback: ImmuneRuleExecutionMode) -> ImmuneRuleExecutionMode {
            guard let raw = modesObj[key] as? String,
                  let parsed = ImmuneRuleExecutionMode(rawValue: raw) else {
                return fallback
            }
            return parsed
        }

        return ImmuneRuleModeMapDTO(
            shadowLoopBreaker: parseMode(GraduatableImmuneRuleId.shadowLoopBreaker.rawValue, fallback: defaultLoopBreaker),
            shadowUnverifiedStop: parseMode(GraduatableImmuneRuleId.shadowUnverifiedStop.rawValue, fallback: .shadow),
            shadowEvidenceTamper: parseMode(GraduatableImmuneRuleId.shadowEvidenceTamper.rawValue, fallback: .softBlock),
            shadowChecklistIncomplete: parseMode(GraduatableImmuneRuleId.shadowChecklistIncomplete.rawValue, fallback: .shadow),
            shadowCodeRedlineStop: parseMode(GraduatableImmuneRuleId.shadowCodeRedlineStop.rawValue, fallback: .shadow)
        )
    }

    public static func readSteeringAutonomyMode(from fileURL: URL?) -> SteeringAutonomyMode {
        guard let fileURL,
              let data = try? Data(contentsOf: fileURL),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let raw = root["steeringAutonomyMode"] as? String,
              let parsed = SteeringAutonomyMode(rawValue: raw) else {
            return .assist
        }
        return parsed
    }

    private func resolvedGuardConfigURL() -> URL? {
        if let guardConfigURL {
            return guardConfigURL
        }
        if Self.isRunningUnderXCTest {
            return nil
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".agentpulse/guard-config.json", isDirectory: false)
    }

    private func writeGuardConfigFile() {
        guard let fileURL = resolvedGuardConfigURL() else { return }
        var dict: [String: Any] = [:]
        if let existingData = try? Data(contentsOf: fileURL),
           let existingObj = try? JSONSerialization.jsonObject(with: existingData) as? [String: Any] {
            dict = existingObj
        }
        dict["dangerousCommandGuardEnabled"] = dangerousCommandGuardEnabled
        dict["gitPushAndReleaseGuardEnabled"] = gitPushAndReleaseGuardEnabled
        dict["headlessGitGuardEnabled"] = headlessGitGuardEnabled
        dict["agyIslandQuestionReplyEnabled"] = agyIslandQuestionReplyEnabled
        dict["runtimeGuardrailHintsEnabled"] = runtimeGuardrailHintsEnabled
        dict["preventInteractiveHangEnabled"] = preventInteractiveHangEnabled
        dict["preventRunawayCommandEnabled"] = preventRunawayCommandEnabled
        dict["secretGuardEnabled"] = secretGuardEnabled
        dict["coldCacheAlertEnabled"] = coldCacheAlertEnabled
        dict["cacheKeepaliveEnabled"] = cacheKeepaliveEnabled
        dict["cacheKeepaliveMaxPings"] = cacheKeepaliveMaxPings
        dict["cacheKeepalivePauseOnBattery"] = cacheKeepalivePauseOnBattery
        dict["immuneRuleModes"] = immuneRuleModes.toWireDictionary()
        dict["steeringAutonomyMode"] = steeringAutonomyMode.rawValue
        dict["trustedProjects"] = trustedProjects
        dict["dangerousCommandExcludeProjects"] = dangerousCommandExcludeProjects
        dict["gitPushAndReleaseExcludeProjects"] = gitPushAndReleaseExcludeProjects
        dict["updatedAt"] = Date().timeIntervalSince1970 * 1000
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]) else { return }
        let fm = FileManager.default
        let dirURL = fileURL.deletingLastPathComponent()
        try? fm.createDirectory(at: dirURL, withIntermediateDirectories: true)
        try? data.write(to: fileURL, options: .atomic)
    }

    private func clearInFlightSources() {
        inFlightSourceIds.removeAll()
        for task in inFlightSourceTimeoutTasks.values {
            task.cancel()
        }
        inFlightSourceTimeoutTasks.removeAll()

        inFlightHarnessPackIds.removeAll()
        for task in inFlightHarnessPackTimeoutTasks.values {
            task.cancel()
        }
        inFlightHarnessPackTimeoutTasks.removeAll()

        inFlightHookCleanupKeys.removeAll()
        for task in inFlightHookCleanupTimeoutTasks.values {
            task.cancel()
        }
        inFlightHookCleanupTimeoutTasks.removeAll()

        clearInFlightPlaybooks()

        isBatchApplyingPlaybooks = false
        pendingPlaybookBatchQueue.removeAll()
        activeBatchPlaybookKey = nil
        batchPlaybookTotalCount = 0
        batchPlaybookCompletedCount = 0
        batchHadError = false
        batchLastErrorMessage = nil

        isManagedArtifactsRefreshing = false
        managedArtifactsRefreshTimeoutTask?.cancel()
        managedArtifactsRefreshTimeoutTask = nil
        inFlightManagedArtifactAction = nil
        managedArtifactsActionTimeoutTask?.cancel()
        managedArtifactsActionTimeoutTask = nil

        isBatchHookInstallInFlight = false
        pendingBatchHookInstallSourceIds.removeAll()
        batchHookInstallTimeoutTask?.cancel()
        batchHookInstallTimeoutTask = nil

        clearInFlightContextPolicyRequests()
        isOtlpReceiverUpdating = false
        updatingOtlpToolId = nil
        otlpReceiverUpdateTimeoutTask?.cancel()
        otlpReceiverUpdateTimeoutTask = nil
        clearInFlightLocalHooksRequests()
    }

    private func clearInFlightPlaybooks(forSourceId sourceId: String? = nil) {
        if let sourceId {
            let prefix = "\(sourceId):"
            let matchedKeys = inFlightPlaybookKeys.filter { $0.hasPrefix(prefix) }
            for key in matchedKeys {
                inFlightPlaybookKeys.remove(key)
                inFlightPlaybookTimeoutTasks.removeValue(forKey: key)?.cancel()
            }
        } else {
            inFlightPlaybookKeys.removeAll()
            for task in inFlightPlaybookTimeoutTasks.values {
                task.cancel()
            }
            inFlightPlaybookTimeoutTasks.removeAll()
        }
    }

    public func clearAllAlwaysAllowRules() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "clear_all_always_allow_rules"]
        )
        client.sendRevokeAlwaysAllowRule(sessionId: nil, ruleKey: nil, clearAll: true)
    }

    public func refreshApprovalAudit() {
        client.sendApprovalAuditRefresh()
    }

    public func revokeAlwaysAllowRule(sessionId: String, ruleKey: String) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "revoke_always_allow_rule",
                "sessionId": sessionId,
                "ruleKey": ruleKey,
            ]
        )
        client.sendRevokeAlwaysAllowRule(sessionId: sessionId, ruleKey: ruleKey, clearAll: false)
    }

    public func upsertPolicyRule(
        scope: PolicyRuleScope,
        cwd: String? = nil,
        ruleId: String? = nil,
        pattern: String,
        action: String,
        reason: String,
        enabled: Bool = true,
        excludeProjects: [String]? = nil
    ) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "upsert_policy_rule",
                "scope": scope.rawValue,
                "ruleAction": action,
            ]
        )
        client.send(
            .policyRuleUpsert(
                scope: scope.rawValue,
                cwd: cwd,
                ruleId: ruleId,
                pattern: pattern,
                action: action,
                reason: reason,
                enabled: enabled,
                excludeProjects: excludeProjects
            )
        )
    }

    public func deletePolicyRule(filePath: String, ruleId: String) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "delete_policy_rule",
                "ruleId": ruleId,
            ]
        )
        client.send(.policyRuleDelete(filePath: filePath, ruleId: ruleId))
    }

    public func upsertCodeRule(
        scope: PolicyRuleScope,
        cwd: String? = nil,
        ruleId: String? = nil,
        files: [String],
        exclude: [String] = [],
        forbidPattern: String? = nil,
        forbidImportsFrom: [String]? = nil,
        commentPolicy: CommentPolicyConfig? = nil,
        protectPath: Bool = false,
        ignoreCommentLines: Bool = true,
        severity: String = "red",
        reason: String,
        fixHint: String? = nil,
        enabled: Bool = true,
        excludeProjects: [String]? = nil
    ) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "upsert_code_rule",
                "scope": scope.rawValue,
                "severity": severity,
            ]
        )
        client.send(
            .policyCodeRuleUpsert(
                scope: scope.rawValue,
                cwd: cwd,
                ruleId: ruleId,
                files: files,
                exclude: exclude.isEmpty ? nil : exclude,
                forbidPattern: forbidPattern,
                forbidImportsFrom: (forbidImportsFrom?.isEmpty == false) ? forbidImportsFrom : nil,
                commentPolicy: commentPolicy,
                protectPath: protectPath,
                ignoreCommentLines: ignoreCommentLines,
                severity: severity,
                reason: reason,
                fixHint: fixHint,
                enabled: enabled,
                excludeProjects: excludeProjects
            )
        )
    }

    public func deleteCodeRule(filePath: String, ruleId: String) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "delete_code_rule",
                "ruleId": ruleId,
            ]
        )
        client.send(.policyCodeRuleDelete(filePath: filePath, ruleId: ruleId))
    }

    public func upsertDeliveryContract(
        scope: PolicyRuleScope,
        cwd: String? = nil,
        ruleId: String? = nil,
        whenModified: [String],
        exclude: [String] = [],
        requireVerify: [String],
        label: String,
        verifyHint: String,
        enabled: Bool = true,
        excludeProjects: [String]? = nil
    ) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "upsert_delivery_contract",
                "scope": scope.rawValue,
            ]
        )
        client.send(
            .policyDeliveryContractUpsert(
                scope: scope.rawValue,
                cwd: cwd,
                ruleId: ruleId,
                whenModified: whenModified,
                exclude: exclude.isEmpty ? nil : exclude,
                requireVerify: requireVerify,
                label: label,
                verifyHint: verifyHint,
                enabled: enabled,
                excludeProjects: excludeProjects
            )
        )
    }

    public func deleteDeliveryContract(filePath: String, ruleId: String) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "delete_delivery_contract",
                "ruleId": ruleId,
            ]
        )
        client.send(.policyDeliveryContractDelete(filePath: filePath, ruleId: ruleId))
    }

    public func recordColdCacheHandoff(wave: WorkWave, hygiene: SessionHygieneReport) {
        let owner = workspaces.first(where: { $0.waves.contains(where: { $0.id == wave.id }) })
            ?? selectedWorkspace
        let agent = wave.orchestratorAgentType
            ?? wave.agentTypes.first
            ?? wave.workers.first?.agentType
            ?? "unknown"
        let trimmedSessionId = hygiene.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionId = trimmedSessionId.isEmpty ? wave.primarySessionId : trimmedSessionId
        let contextTokens = hygiene.latestContextTokens ?? 180_000
        let idleMinutes = hygiene.idleMinutes ?? 10
        let headline = hygiene.headline.trimmingCharacters(in: .whitespacesAndNewlines)

        recordLiveCorrection(
            kind: "cold_cache_handoff",
            agent: agent,
            cwd: owner?.cwd,
            projectName: owner?.projectName,
            title: "冷对话一键开新窗",
            detail: "\(contextTokens)|\(idleMinutes)",
            command: nil,
            reason: headline.isEmpty ? "闲置长对话续聊前一键切换新窗" : headline,
            sessionId: sessionId.isEmpty ? nil : sessionId
        )
    }

    public func recordLiveCorrection(
        kind: String,
        agent: String,
        cwd: String?,
        projectName: String?,
        title: String,
        detail: String? = nil,
        command: String? = nil,
        reason: String? = nil,
        sessionId: String? = nil
    ) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "record_live_correction",
                "kind": kind,
                "agent": agent,
            ]
        )
        client.send(
            .recordLiveCorrection(
                kind: kind,
                agent: agent,
                cwd: cwd,
                projectName: projectName,
                title: title,
                detail: detail,
                command: command,
                reason: reason,
                sessionId: sessionId
            )
        )
    }

    // MARK: - Phase 3 (P5): Wave Checkpoint Rollback & Undo

    internal static func normalizedCheckpointCwd(_ raw: String?) -> String {
        guard let raw else { return "" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var url = URL(fileURLWithPath: trimmed).standardized
        var trailingComponents: [String] = []
        let fileManager = FileManager.default
        while !fileManager.fileExists(atPath: url.path) {
            let parent = url.deletingLastPathComponent()
            let component = url.lastPathComponent
            if component.isEmpty || parent.path == url.path {
                break
            }
            trailingComponents.append(component)
            url = parent
        }
        var resolved = url.resolvingSymlinksInPath().standardized
        for component in trailingComponents.reversed() {
            resolved.appendPathComponent(component)
        }
        return resolved.standardized.path
    }

    public func hasActiveWaveCheckpoint(forCwd cwd: String?) -> Bool {
        let target = Self.normalizedCheckpointCwd(cwd)
        guard !target.isEmpty else { return false }
        guard let workspace = workspaces.first(where: {
            Self.normalizedCheckpointCwd($0.cwd).caseInsensitiveCompare(target) == .orderedSame
        }) else {
            return false
        }
        if let runningWave = workspace.waves.first(where: \.isRunning) {
            guard let checkpoint = runningWave.checkpoint else { return false }
            return (checkpoint.status == .ready || checkpoint.status == .undone)
                && !checkpoint.isPostMutationBaseline
        }
        guard let latestCheckpoint = workspace.waves.first?.checkpoint else { return false }
        return (latestCheckpoint.status == .ready || latestCheckpoint.status == .undone)
            && !latestCheckpoint.isPostMutationBaseline
    }

    public func rollbackWaveCheckpoint(
        cwd: String,
        waveId: String,
        checkpointId: String?,
        filePaths: [String]?,
        reason: String? = nil,
        onResult: ((Bool) -> Void)? = nil
    ) {
        let trimmedWaveId = waveId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedWaveId.isEmpty, !trimmedCwd.isEmpty else {
            onResult?(false)
            return
        }
        guard !checkpointBusyWaveIds.contains(trimmedWaveId) else {
            onResult?(false)
            return
        }

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "rollback_wave_checkpoint",
                "cwd": trimmedCwd,
                "waveId": trimmedWaveId,
                "checkpointId": checkpointId ?? "",
            ]
        )

        let requestId = UUID().uuidString
        checkpointBusyWaveIds.insert(trimmedWaveId)
        checkpointRequestIdByWaveId[trimmedWaveId] = requestId
        if let onResult {
            checkpointCallbacksByRequestId[requestId] = onResult
        }
        scheduleCheckpointTimeout(for: trimmedWaveId, requestId: requestId, timeoutMessage: "回退操作超时，请稍后重试")
        client.send(
            .rollbackWaveCheckpoint(
                requestId: requestId,
                cwd: trimmedCwd,
                waveId: trimmedWaveId,
                checkpointId: checkpointId,
                filePaths: filePaths,
                reason: reason
            )
        )
    }

    public func undoWaveRollback(
        cwd: String,
        waveId: String,
        checkpointId: String?
    ) {
        let trimmedWaveId = waveId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedWaveId.isEmpty, !trimmedCwd.isEmpty else { return }
        guard !checkpointBusyWaveIds.contains(trimmedWaveId) else { return }

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "undo_wave_rollback",
                "cwd": trimmedCwd,
                "waveId": trimmedWaveId,
                "checkpointId": checkpointId ?? "",
            ]
        )

        let requestId = UUID().uuidString
        checkpointBusyWaveIds.insert(trimmedWaveId)
        checkpointRequestIdByWaveId[trimmedWaveId] = requestId
        scheduleCheckpointTimeout(for: trimmedWaveId, requestId: requestId, timeoutMessage: "撤销回滚超时，请稍后重试")
        client.send(
            .undoWaveRollback(
                requestId: requestId,
                cwd: trimmedCwd,
                waveId: trimmedWaveId,
                checkpointId: checkpointId
            )
        )
    }

    private func scheduleCheckpointTimeout(for waveId: String, requestId: String, timeoutMessage: String) {
        checkpointTimeoutTasks[waveId]?.cancel()
        checkpointTimeoutTasks[waveId] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.checkpointRequestIdByWaveId[waveId] == requestId {
                self.checkpointRequestIdByWaveId.removeValue(forKey: waveId)
            }
            let callback = self.checkpointCallbacksByRequestId.removeValue(forKey: requestId)
            if self.checkpointBusyWaveIds.remove(waveId) != nil {
                self.showToast(timeoutMessage)
            }
            self.checkpointTimeoutTasks.removeValue(forKey: waveId)
            callback?(false)
        }
    }

    private func clearInFlightCheckpointRequests() {
        for task in checkpointTimeoutTasks.values {
            task.cancel()
        }
        checkpointTimeoutTasks.removeAll()
        let callbacks = Array(checkpointCallbacksByRequestId.values)
        checkpointCallbacksByRequestId.removeAll()
        checkpointRequestIdByWaveId.removeAll()
        checkpointBusyWaveIds.removeAll()
        for callback in callbacks {
            callback(false)
        }
    }

    // MARK: - Phase 6B: Worktree Isolation, Merge-Back & Removal

    public func createIsolatedWorktree(
        repoRoot: String,
        projectName: String,
        branchSlug: String,
        goal: String? = nil,
        conflictingFiles: [String] = []
    ) {
        let trimmedRepoRoot = repoRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSlug = branchSlug.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedRepoRoot.isEmpty, !trimmedSlug.isEmpty else { return }
        guard !worktreeBusyPaths.contains(trimmedRepoRoot) else { return }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "worktree_create",
                "repoRoot": trimmedRepoRoot,
                "branchSlug": trimmedSlug,
            ]
        )

        worktreeBusyPaths.insert(trimmedRepoRoot)
        worktreeBusyKeyByRequestId[requestId] = trimmedRepoRoot
        worktreeCreateContextByRequestId[requestId] = WorktreeCreateContext(
            projectName: projectName,
            sourceCwd: trimmedRepoRoot,
            goal: goal,
            conflictingFiles: conflictingFiles
        )
        scheduleWorktreeTimeout(
            for: trimmedRepoRoot,
            requestId: requestId,
            timeoutMessage: "创建隔离 Worktree 超时，请稍后重试"
        )
        client.send(
            .worktreeCreate(
                requestId: requestId,
                repoRoot: trimmedRepoRoot,
                baseRef: nil,
                branchSlug: trimmedSlug,
                targetDir: nil
            )
        )
    }

    public func inspectWorktreeDiff(worktreePath: String, baseRef: String? = nil) {
        let trimmedPath = worktreePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPath.isEmpty else { return }
        guard !worktreeBusyPaths.contains(trimmedPath) else { return }

        let requestId = UUID().uuidString
        worktreeBusyPaths.insert(trimmedPath)
        worktreeBusyKeyByRequestId[requestId] = trimmedPath
        scheduleWorktreeTimeout(
            for: trimmedPath,
            requestId: requestId,
            timeoutMessage: "检查 Worktree 差异超时，请稍后重试"
        )
        client.send(
            .worktreeInspect(
                requestId: requestId,
                worktreePath: trimmedPath,
                baseRef: baseRef
            )
        )
    }

    public func mergeWorktreeBack(
        mainRepoRoot: String,
        worktreePath: String,
        branch: String,
        strategy: String = "merge_no_ff"
    ) {
        let trimmedMainRepo = mainRepoRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedWorktree = worktreePath.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedBranch = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedStrategy = strategy.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedStrategy = trimmedStrategy.isEmpty ? "merge_no_ff" : trimmedStrategy
        guard !trimmedMainRepo.isEmpty, !trimmedWorktree.isEmpty, !trimmedBranch.isEmpty else { return }
        guard !worktreeBusyPaths.contains(trimmedWorktree) else { return }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "worktree_merge_back",
                "mainRepoRoot": trimmedMainRepo,
                "worktreePath": trimmedWorktree,
                "branch": trimmedBranch,
            ]
        )

        worktreeBusyPaths.insert(trimmedWorktree)
        worktreeBusyKeyByRequestId[requestId] = trimmedWorktree
        scheduleWorktreeTimeout(
            for: trimmedWorktree,
            requestId: requestId,
            timeoutMessage: "合回主分支超时，请稍后重试"
        )
        client.send(
            .worktreeMergeBack(
                requestId: requestId,
                mainRepoRoot: trimmedMainRepo,
                worktreePath: trimmedWorktree,
                branch: trimmedBranch,
                strategy: resolvedStrategy
            )
        )
    }

    public func removeWorktree(
        mainRepoRoot: String,
        worktreePath: String,
        deleteBranch: Bool = true,
        force: Bool = false
    ) {
        let trimmedMainRepo = mainRepoRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedWorktree = worktreePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedMainRepo.isEmpty, !trimmedWorktree.isEmpty else { return }
        guard !worktreeBusyPaths.contains(trimmedWorktree) else { return }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "worktree_remove",
                "mainRepoRoot": trimmedMainRepo,
                "worktreePath": trimmedWorktree,
                "deleteBranch": deleteBranch ? "1" : "0",
            ]
        )

        worktreeBusyPaths.insert(trimmedWorktree)
        worktreeBusyKeyByRequestId[requestId] = trimmedWorktree
        scheduleWorktreeTimeout(
            for: trimmedWorktree,
            requestId: requestId,
            timeoutMessage: "清理 Worktree 超时，请稍后重试"
        )
        client.send(
            .worktreeRemove(
                requestId: requestId,
                mainRepoRoot: trimmedMainRepo,
                worktreePath: trimmedWorktree,
                deleteBranch: deleteBranch,
                force: force
            )
        )
    }

    public func openWorktreeInFinder(_ path: String) {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !Self.isRunningUnderXCTest else { return }
        let url = URL(fileURLWithPath: trimmed)
        guard FileManager.default.fileExists(atPath: url.path) else {
            showToast("Worktree 目录已不存在")
            return
        }
        if !NSWorkspace.shared.open(url) {
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }
    }

    public func openWorktreeInTerminal(_ path: String) {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !Self.isRunningUnderXCTest else { return }
        let url = URL(fileURLWithPath: trimmed)
        guard FileManager.default.fileExists(atPath: url.path) else {
            showToast("Worktree 目录已不存在")
            return
        }
        if let terminalURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Terminal") {
            let config = NSWorkspace.OpenConfiguration()
            NSWorkspace.shared.open([url], withApplicationAt: terminalURL, configuration: config)
        } else {
            NSWorkspace.shared.open(url)
        }
    }

    private func scheduleWorktreeTimeout(
        for pathKey: String,
        requestId: String,
        timeoutMessage: String
    ) {
        worktreeTimeoutTasks[pathKey]?.cancel()
        worktreeTimeoutTasks[pathKey] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.worktreeBusyKeyByRequestId.removeValue(forKey: requestId)
            self.worktreeCreateContextByRequestId.removeValue(forKey: requestId)
            if self.worktreeBusyPaths.remove(pathKey) != nil {
                self.showToast(timeoutMessage)
            }
            self.worktreeTimeoutTasks.removeValue(forKey: pathKey)
        }
    }

    private func clearInFlightWorktreeRequests() {
        for task in worktreeTimeoutTasks.values {
            task.cancel()
        }
        worktreeTimeoutTasks.removeAll()
        worktreeBusyKeyByRequestId.removeAll()
        worktreeCreateContextByRequestId.removeAll()
        worktreeBusyPaths.removeAll()
    }

    private func copyToPasteboardSafely(_ text: String, toast: String) {
        guard !text.isEmpty else { return }
        if !Self.isRunningUnderXCTest {
            copyToClipboard(text, toast: toast)
        } else {
            AppTraceRecorder.shared.record("user_action", data: ["action": "copy_to_clipboard"])
            showToast(toast)
        }
    }

    // MARK: - Phase 5 (S4) / 6A: In-Flight Steering & Orchestrator Follow-Up Comment

    public static func steeringBusyKey(cwd: String, sessionId: String?) -> String {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let sid = trimmedSessionId, !sid.isEmpty {
            return "\(trimmedCwd)#\(sid)"
        }
        return trimmedCwd
    }

    public func isSteeringBusy(cwd: String, sessionId: String? = nil) -> Bool {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else { return false }
        let key = Self.steeringBusyKey(cwd: trimmedCwd, sessionId: sessionId)
        if steeringBusyKeys.contains(key) { return true }
        let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedSessionId == nil || trimmedSessionId?.isEmpty == true {
            return headlessControlBusyCwds.contains(trimmedCwd)
        }
        return false
    }

    private static func normalizedImageAttachments(_ attachments: [String]) -> [String] {
        Array(
            attachments
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(CommentImageAttachmentStore.maxAttachments)
        )
    }

    public func enqueueHeadlessSteering(
        cwd: String,
        sessionId: String?,
        mode: HeadlessSteeringMode,
        message: String,
        attachments: [String] = [],
        terminateStalledProcess: Bool = false,
        suppressOptimisticToast: Bool = false,
        onResult: ((Bool) -> Void)? = nil
    ) {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedAttachments = Self.normalizedImageAttachments(attachments)
        guard !trimmedCwd.isEmpty, (!trimmedMessage.isEmpty || !normalizedAttachments.isEmpty) else {
            onResult?(false)
            return
        }

        let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSessionId = (trimmedSessionId?.isEmpty == false) ? trimmedSessionId : nil
        let busyKey = Self.steeringBusyKey(cwd: trimmedCwd, sessionId: resolvedSessionId)
        guard !steeringBusyKeys.contains(busyKey) else {
            onResult?(false)
            return
        }

        let requestId = UUID().uuidString
        let allImages = normalizedAttachments.allSatisfy { CommentImageAttachmentStore.isImagePath($0) }
        let resolvedMessage = trimmedMessage.isEmpty
            ? (allImages ? "（见附图）" : "（见附件）")
            : trimmedMessage

        var traceData: [String: String] = [
            "action": "headless_steer_enqueue",
            "cwd": trimmedCwd,
            "mode": mode.rawValue,
        ]
        if let resolvedSessionId {
            traceData["sessionId"] = resolvedSessionId
        }
        if !normalizedAttachments.isEmpty {
            traceData["attachmentCount"] = "\(normalizedAttachments.count)"
        }
        AppTraceRecorder.shared.record("user_action", data: traceData)

        userClearedSteeringUntilByKey.removeValue(forKey: busyKey)
        if resolvedSessionId == nil {
            userClearedSteeringUntilByKey.removeValue(forKey: trimmedCwd)
        }
        steeringBusyKeys.insert(busyKey)
        headlessControlBusyCwds.insert(trimmedCwd)
        headlessControlBusyKeyByRequestId[requestId] = busyKey
        headlessControlCwdByRequestId[requestId] = trimmedCwd
        if let onResult {
            headlessControlCallbacksByRequestId[requestId] = onResult
        }
        if !normalizedAttachments.isEmpty {
            let unitLabel = allImages ? "张图片" : "个附件"
            headlessSteerAttachmentMetaByRequestId[requestId] = (
                attachmentCount: normalizedAttachments.count,
                isAttachmentOnly: trimmedMessage.isEmpty,
                allImages: allImages
            )
            if !suppressOptimisticToast {
                if trimmedMessage.isEmpty {
                    showToast("已排队 \(normalizedAttachments.count) \(unitLabel)")
                } else {
                    showToast("已排队（含 \(normalizedAttachments.count) \(unitLabel)）")
                }
            }
        }
        scheduleHeadlessControlTimeout(
            for: busyKey,
            cwd: trimmedCwd,
            requestId: requestId,
            timeoutMessage: "后台发送指令超时，请稍后重试"
        )
        client.send(
            .headlessSteerEnqueue(
                requestId: requestId,
                cwd: trimmedCwd,
                sessionId: resolvedSessionId,
                mode: mode,
                message: resolvedMessage,
                attachments: normalizedAttachments.isEmpty ? nil : normalizedAttachments,
                terminateStalledProcess: (mode == .hardBrake && terminateStalledProcess) ? true : nil
            )
        )
    }

    public func clearHeadlessSteering(cwd: String, sessionId: String? = nil) {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else { return }

        let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSessionId = (trimmedSessionId?.isEmpty == false) ? trimmedSessionId : nil
        let busyKey = Self.steeringBusyKey(cwd: trimmedCwd, sessionId: resolvedSessionId)
        guard !steeringBusyKeys.contains(busyKey) else { return }

        let requestId = UUID().uuidString
        var traceData: [String: String] = [
            "action": "headless_steer_clear",
            "cwd": trimmedCwd,
        ]
        if let resolvedSessionId {
            traceData["sessionId"] = resolvedSessionId
        }
        AppTraceRecorder.shared.record("user_action", data: traceData)

        let clearSuppressionExpiry = Date().addingTimeInterval(15)
        userClearedSteeringUntilByKey[busyKey] = clearSuppressionExpiry
        if resolvedSessionId == nil {
            userClearedSteeringUntilByKey[trimmedCwd] = clearSuppressionExpiry
        }

        steeringBusyKeys.insert(busyKey)
        headlessControlBusyCwds.insert(trimmedCwd)
        headlessControlBusyKeyByRequestId[requestId] = busyKey
        headlessControlCwdByRequestId[requestId] = trimmedCwd
        scheduleHeadlessControlTimeout(
            for: busyKey,
            cwd: trimmedCwd,
            requestId: requestId,
            timeoutMessage: "撤回指令超时，请稍后重试"
        )
        client.send(
            .headlessSteerClear(
                requestId: requestId,
                cwd: trimmedCwd,
                sessionId: resolvedSessionId
            )
        )
    }

    public func forceSettleSession(
        cwd: String,
        sessionId: String? = nil,
        reason: String? = nil,
        onResult: ((Bool) -> Void)? = nil
    ) {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else {
            onResult?(false)
            return
        }

        let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSessionId = (trimmedSessionId?.isEmpty == false) ? trimmedSessionId : nil
        let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedReason = (trimmedReason?.isEmpty == false) ? trimmedReason : nil
        let busyKey = Self.steeringBusyKey(cwd: trimmedCwd, sessionId: resolvedSessionId)
        guard !steeringBusyKeys.contains(busyKey) else {
            onResult?(false)
            return
        }

        let requestId = UUID().uuidString
        var traceData: [String: String] = [
            "action": "session_force_settle",
            "cwd": trimmedCwd,
        ]
        if let resolvedSessionId {
            traceData["sessionId"] = resolvedSessionId
        }
        if let resolvedReason {
            traceData["reason"] = resolvedReason
        }
        AppTraceRecorder.shared.record("user_action", data: traceData)

        let clearSuppressionExpiry = Date().addingTimeInterval(15)
        userClearedSteeringUntilByKey[busyKey] = clearSuppressionExpiry
        if resolvedSessionId == nil {
            userClearedSteeringUntilByKey[trimmedCwd] = clearSuppressionExpiry
        }

        steeringBusyKeys.insert(busyKey)
        headlessControlBusyCwds.insert(trimmedCwd)
        headlessControlBusyKeyByRequestId[requestId] = busyKey
        headlessControlCwdByRequestId[requestId] = trimmedCwd
        if let onResult {
            headlessControlCallbacksByRequestId[requestId] = onResult
        }
        scheduleHeadlessControlTimeout(
            for: busyKey,
            cwd: trimmedCwd,
            requestId: requestId,
            timeoutMessage: "结束本地会话超时，请稍后重试"
        )
        client.send(
            .sessionForceSettle(
                requestId: requestId,
                cwd: trimmedCwd,
                sessionId: resolvedSessionId,
                reason: resolvedReason
            )
        )
    }

    public func postOrchestratorComment(
        provider: String? = nil,
        issueId: String,
        cwd: String?,
        content: String,
        attachments: [String] = [],
        wave: WorkWave? = nil,
        workspace: WorkspaceSummary? = nil,
        onResult: ((Bool) -> Void)? = nil
    ) {
        let explicitProvider = provider?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedProvider: String = {
            if let explicitProvider, !explicitProvider.isEmpty {
                return explicitProvider
            }
            if let waveProvider = wave?.externalTask?.resolvedProvider {
                return waveProvider
            }
            if let wsProvider = workspace?.externalTaskProvider {
                return wsProvider
            }
            return "external"
        }()
        let trimmedIssueId = issueId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedContent = content.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedAttachments = Self.normalizedImageAttachments(attachments)
        let trimmedCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedCwd = (trimmedCwd?.isEmpty == false) ? trimmedCwd : nil
        guard !trimmedIssueId.isEmpty, (!trimmedContent.isEmpty || !normalizedAttachments.isEmpty) else {
            onResult?(false)
            return
        }

        let busyKey = resolvedCwd ?? trimmedIssueId
        guard !headlessControlBusyCwds.contains(busyKey) else {
            onResult?(false)
            return
        }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "orchestrator_post_comment",
                "provider": resolvedProvider,
                "issueId": trimmedIssueId,
                "attachmentCount": "\(normalizedAttachments.count)",
            ]
        )

        headlessControlBusyCwds.insert(busyKey)
        headlessControlBusyKeyByRequestId[requestId] = busyKey
        headlessControlCwdByRequestId[requestId] = busyKey
        if let onResult {
            headlessControlCallbacksByRequestId[requestId] = onResult
        }
        scheduleHeadlessControlTimeout(
            for: busyKey,
            cwd: busyKey,
            requestId: requestId,
            timeoutMessage: "回写平台评论超时，请稍后重试"
        )
        client.send(
            .orchestratorPostComment(
                requestId: requestId,
                provider: resolvedProvider,
                issueId: trimmedIssueId,
                cwd: resolvedCwd,
                content: trimmedContent,
                attachments: normalizedAttachments.isEmpty ? nil : normalizedAttachments
            )
        )
    }

    private func scheduleHeadlessControlTimeout(
        for key: String,
        cwd: String,
        requestId: String,
        timeoutMessage: String
    ) {
        headlessControlTimeoutTasks[key]?.cancel()
        headlessControlTimeoutTasks[key] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 12_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.headlessControlBusyKeyByRequestId.removeValue(forKey: requestId)
            self.headlessControlCwdByRequestId.removeValue(forKey: requestId)
            self.headlessSteerAttachmentMetaByRequestId.removeValue(forKey: requestId)
            let callback = self.headlessControlCallbacksByRequestId.removeValue(forKey: requestId)
            let removedSteering = self.steeringBusyKeys.remove(key) != nil
            let removedLegacy = self.headlessControlBusyCwds.contains(cwd)
            self.releaseLegacyHeadlessBusyCwdIfIdle(cwd)
            if removedSteering || (key == cwd && removedLegacy) {
                self.showToast(timeoutMessage)
            }
            self.headlessControlTimeoutTasks.removeValue(forKey: key)
            callback?(false)
        }
    }

    private func clearInFlightHeadlessControlRequests() {
        for task in headlessControlTimeoutTasks.values {
            task.cancel()
        }
        headlessControlTimeoutTasks.removeAll()
        let callbacks = Array(headlessControlCallbacksByRequestId.values)
        headlessControlCallbacksByRequestId.removeAll()
        headlessControlBusyKeyByRequestId.removeAll()
        headlessControlCwdByRequestId.removeAll()
        headlessSteerAttachmentMetaByRequestId.removeAll()
        steeringBusyKeys.removeAll()
        headlessControlBusyCwds.removeAll()
        for callback in callbacks {
            callback(false)
        }
    }

    private func releaseLegacyHeadlessBusyCwdIfIdle(_ cwd: String) {
        let trimmed = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let normalized = Self.normalizedCheckpointCwd(trimmed)
        let stillBusy = headlessControlCwdByRequestId.values.contains { activeCwd in
            activeCwd == trimmed
                || (!normalized.isEmpty && Self.normalizedCheckpointCwd(activeCwd) == normalized)
        }
        if !stillBusy {
            headlessControlBusyCwds.remove(trimmed)
            if !normalized.isEmpty, normalized != trimmed {
                headlessControlBusyCwds.remove(normalized)
            }
        }
    }

    // MARK: - v0.9 交互请求（权限确认 / 单选多选问答）

    private static func nonEmptyTrimmedStatic(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    public static func extractUserFeedbackSnippet(from rawReason: String?) -> String? {
        guard let trimmed = nonEmptyTrimmedStatic(rawReason) else { return nil }
        let openMarker = "修改意见：「"
        if let openRange = trimmed.range(of: openMarker),
           let closeRange = trimmed.range(of: "」", options: .backwards),
           closeRange.lowerBound >= openRange.upperBound {
            let extracted = String(trimmed[openRange.upperBound..<closeRange.lowerBound])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return extracted.isEmpty ? nil : extracted
        }
        return trimmed
    }

    public static func summarizeInteractionAnswers(_ answers: [InteractionAnswer]?) -> String? {
        guard let answers, !answers.isEmpty else { return nil }
        var seen = Set<String>()
        var items: [String] = []
        for answer in answers {
            let trimmedCustom = nonEmptyTrimmedStatic(answer.customText)
            if answer.skipped == true && answer.selectedOptions.isEmpty && trimmedCustom == nil {
                continue
            }
            for option in answer.selectedOptions {
                if let trimmedOption = nonEmptyTrimmedStatic(option),
                   seen.insert(trimmedOption).inserted {
                    items.append(trimmedOption)
                }
            }
            if let trimmedCustom, seen.insert(trimmedCustom).inserted {
                items.append(trimmedCustom)
            }
        }
        return items.isEmpty ? nil : items.joined(separator: " · ")
    }

    static func compactCommandOrToolHint(for request: InteractionRequest?) -> String? {
        guard let request else { return nil }
        if let rawCmd = request.command?
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression),
           let trimmedCmd = nonEmptyTrimmedStatic(rawCmd) {
            return trimmedCmd.count > 36 ? String(trimmedCmd.prefix(35)) + "…" : trimmedCmd
        }
        return nonEmptyTrimmedStatic(request.toolName)
    }

    private struct ResolvedReceiptContext {
        let targetName: String
        let agentType: String
        let workspaceId: String
        let cwd: String
        let sessionId: String
        let externalTaskId: String?
        let externalUrl: String?
    }

    private static func resolveReceiptContext(
        request: InteractionRequest?,
        workspace: WorkspaceSummary?,
        defaultAgentType: String = "agent"
    ) -> ResolvedReceiptContext {
        let reqSid = nonEmptyTrimmedStatic(request?.sessionId)
        let validReqSid = (reqSid?.lowercased() == "unknown") ? nil : reqSid
        let reqCwd = nonEmptyTrimmedStatic(request?.cwd)

        let matchedWave: WorkWave? = {
            guard let waves = workspace?.waves, !waves.isEmpty else { return nil }
            if let sid = validReqSid,
               let bySid = waves.first(where: {
                   $0.primarySessionId == sid || $0.workers.contains(where: { $0.sessionId == sid })
               }) {
                return bySid
            }
            if let reqCwd, let externalWorkdir = extractExternalWorkdirKey(reqCwd) {
                if let byPath = waves.first(where: { wave in
                    guard let waveTask = wave.externalTask else { return false }
                    return externalTaskContext(
                        waveTask,
                        matchesPathWorkspaceId: externalWorkdir.workspaceId,
                        taskShortId: externalWorkdir.taskShortId,
                        fallbackWorkspaceId: workspace?.externalTaskRequirement?.workspaceId
                    )
                }) {
                    return byPath
                }
            }
            return waves.count == 1 ? waves.first : nil
        }()

        let matchedTreeNode: ExternalTaskNode? = {
            guard let tree = workspace?.externalTaskRequirement?.issueTree, !tree.isEmpty else { return nil }
            if let waveTaskId = nonEmptyTrimmedStatic(matchedWave?.externalTask?.issueId),
               let node = tree.first(where: { $0.id == waveTaskId }) {
                return node
            }
            if let waveIdent = nonEmptyTrimmedStatic(matchedWave?.externalTask?.identifier),
               let node = tree.first(where: { $0.identifier.caseInsensitiveCompare(waveIdent) == .orderedSame }) {
                return node
            }
            if let reqCwd, let externalWorkdir = extractExternalWorkdirKey(reqCwd) {
                return tree.first(where: { matchesTaskToken(externalWorkdir.taskShortId, againstIssueId: $0.id) })
            }
            return nil
        }()

        let externalTaskId = nonEmptyTrimmedStatic(matchedWave?.externalTask?.issueId)
            ?? matchedTreeNode.flatMap { nonEmptyTrimmedStatic($0.id) }
            ?? nonEmptyTrimmedStatic(matchedWave?.externalTask?.identifier)
            ?? (workspace?.waves.count ?? 0 <= 1 ? nonEmptyTrimmedStatic(workspace?.externalTaskRequirement?.issueId) : nil)

        let matchedIdentifier = nonEmptyTrimmedStatic(matchedWave?.externalTask?.identifier)
            ?? matchedTreeNode.flatMap { nonEmptyTrimmedStatic($0.identifier) }

        let targetName: String = {
            if let matchedIdentifier {
                return matchedIdentifier
            }
            if let reqProject = nonEmptyTrimmedStatic(request?.projectName),
               reqProject.lowercased() != "workdir" {
                return reqProject
            }
            return nonEmptyTrimmedStatic(workspace?.externalTaskRequirement?.identifier)
                ?? nonEmptyTrimmedStatic(workspace?.projectName)
                ?? nonEmptyTrimmedStatic(request?.projectName)
                ?? "Agent"
        }()

        let agentType = nonEmptyTrimmedStatic(request?.agentType)
            ?? workspace?.agentTypes.compactMap(nonEmptyTrimmedStatic).first
            ?? defaultAgentType
        let workspaceId = workspace?.id ?? ""
        let cwd = reqCwd ?? nonEmptyTrimmedStatic(workspace?.cwd) ?? ""
        let sessionId = validReqSid
            ?? nonEmptyTrimmedStatic(matchedWave?.primarySessionId)
            ?? nonEmptyTrimmedStatic(workspace?.primarySessionId)
            ?? ""

        let hasExternalWave = matchedWave?.isHeadlessOrchestrated == true
            || nonEmptyTrimmedStatic(matchedWave?.externalTask?.issueUrl) != nil
        let isExternalWorkspace = workspace?.isExternalTaskWorkspace == true
        let isHeadless = ((isExternalWorkspace || hasExternalWave) && request?.terminal == nil)
            || cwd.contains("/multica_workspaces/")
            || cwd.hasSuffix("/workdir")
        let externalUrl: String? = {
            guard isHeadless else { return nil }
            if let direct = nonEmptyTrimmedStatic(matchedWave?.externalTask?.issueUrl) {
                return direct
            }
            if let req = workspace?.externalTaskRequirement ?? matchedWave?.externalTask,
               let nodeId = externalTaskId,
               let derived = derivedExternalNodeURL(nodeId: nodeId, in: req) {
                return derived
            }
            return nonEmptyTrimmedStatic(matchedWave?.externalTask?.rootIssueUrl)
                ?? nonEmptyTrimmedStatic(workspace?.externalTaskRequirement?.issueUrl)
                ?? nonEmptyTrimmedStatic(workspace?.externalTaskRequirement?.rootIssueUrl)
        }()

        return ResolvedReceiptContext(
            targetName: targetName,
            agentType: agentType,
            workspaceId: workspaceId,
            cwd: cwd,
            sessionId: sessionId,
            externalTaskId: externalTaskId,
            externalUrl: externalUrl
        )
    }

    static func makeInteractionReceiptPeek(
        request: InteractionRequest?,
        workspace: WorkspaceSummary?,
        response: InteractionResponse,
        isConnected: Bool
    ) -> CompletionPeekState? {
        guard response.action != .fallbackNative else { return nil }
        let ctx = resolveReceiptContext(request: request, workspace: workspace)

        let badge: String
        let symbol: String
        let tone: CompletionPeekTone
        let title: String
        let subtitle: String
        let linger: TimeInterval

        if !isConnected {
            badge = "未送达"
            symbol = "exclamationmark.triangle.fill"
            tone = .failed
            title = "未送达 · \(ctx.targetName)"
            subtitle = "后台服务未连接，请切回原窗口核对"
            linger = 4.0
        } else {
            switch response.action {
            case .deny:
                if let snippet = extractUserFeedbackSnippet(from: response.reason) {
                    badge = "已送达"
                    symbol = "arrow.uturn.backward.circle.fill"
                    tone = .warn
                    title = "已送达 · \(ctx.targetName)"
                    subtitle = "修改意见：「\(snippet)」"
                    linger = 2.6
                } else {
                    let cmdHint = compactCommandOrToolHint(for: request)
                    badge = "已拦截"
                    symbol = "xmark.circle.fill"
                    tone = .failed
                    title = "已拦截 · \(ctx.targetName)"
                    subtitle = cmdHint.map { "已拒绝 · \($0)" } ?? "已拒绝本次操作"
                    linger = 1.8
                }
            case .answer:
                let answerSummary = summarizeInteractionAnswers(response.answers)
                badge = "已回复"
                symbol = "checkmark.circle.fill"
                tone = .success
                title = "已回复 · \(ctx.targetName)"
                subtitle = answerSummary.map { "已选：\($0)" } ?? "回答已送达 Agent"
                linger = 2.6
            case .alwaysAllow:
                let cmdHint = compactCommandOrToolHint(for: request)
                badge = "同类免审"
                symbol = "checkmark.circle.fill"
                tone = .success
                title = "已放行 · \(ctx.targetName)"
                subtitle = cmdHint.map { "本会话同类免审 · \($0)" } ?? "已设为本会话同类免审"
                linger = 1.8
            case .allow:
                let cmdHint = compactCommandOrToolHint(for: request)
                badge = "已放行"
                symbol = "checkmark.circle.fill"
                tone = .success
                title = "已放行 · \(ctx.targetName)"
                subtitle = cmdHint.map { "允许本次 · \($0)" } ?? "已允许本次操作"
                linger = 1.8
            case .fallbackNative:
                return nil
            }
        }

        return CompletionPeekState(
            id: "receipt:\(response.requestId):\(UUID().uuidString)",
            workspaceId: ctx.workspaceId,
            externalTaskId: ctx.externalTaskId,
            agentType: ctx.agentType,
            title: title,
            subtitle: subtitle,
            completedCount: 1,
            remainingBusyCount: 0,
            tone: tone,
            followUpPrompt: nil,
            hasCodeChanges: false,
            cwd: ctx.cwd,
            sessionId: ctx.sessionId,
            projectName: ctx.targetName,
            terminal: request?.terminal,
            externalUrl: ctx.externalUrl,
            kind: .actionReceipt,
            actionRequestId: response.requestId,
            receiptBadgeText: badge,
            receiptSymbolName: symbol,
            customLingerSeconds: linger
        )
    }

    static func makeNativeAxReceiptPeek(
        request: InteractionRequest?,
        workspace: WorkspaceSummary?,
        choice: NativeAxApprovalChoice
    ) -> CompletionPeekState? {
        guard choice != .openPanel else { return nil }
        let ctx = resolveReceiptContext(request: request, workspace: workspace, defaultAgentType: "antigravity")
        let cmdHint = compactCommandOrToolHint(for: request)

        let badge: String
        let symbol: String
        let tone: CompletionPeekTone
        let title: String
        let subtitle: String
        let linger: TimeInterval = 1.8

        switch choice {
        case .allowOnce:
            badge = "已放行"
            symbol = "checkmark.circle.fill"
            tone = .success
            title = "已放行 · \(ctx.targetName)"
            subtitle = cmdHint.map { "允许本次 · \($0)" } ?? "已允许本次操作"
        case .allowAlways:
            badge = "原窗口永久允许"
            symbol = "checkmark.circle.fill"
            tone = .success
            title = "已放行 · \(ctx.targetName)"
            subtitle = "已设为原窗口永久允许"
        case .deny:
            badge = "已拦截"
            symbol = "xmark.circle.fill"
            tone = .failed
            title = "已拦截 · \(ctx.targetName)"
            subtitle = cmdHint.map { "已拒绝 · \($0)" } ?? "已拒绝本次操作"
        case .openPanel:
            return nil
        }

        return CompletionPeekState(
            id: "ax-receipt:\(request?.requestId ?? UUID().uuidString):\(UUID().uuidString)",
            workspaceId: ctx.workspaceId,
            externalTaskId: ctx.externalTaskId,
            agentType: ctx.agentType,
            title: title,
            subtitle: subtitle,
            completedCount: 1,
            remainingBusyCount: 0,
            tone: tone,
            followUpPrompt: nil,
            hasCodeChanges: false,
            cwd: ctx.cwd,
            sessionId: ctx.sessionId,
            projectName: ctx.targetName,
            terminal: request?.terminal,
            externalUrl: ctx.externalUrl,
            kind: .actionReceipt,
            actionRequestId: request?.requestId,
            receiptBadgeText: badge,
            receiptSymbolName: symbol,
            customLingerSeconds: linger
        )
    }

    static func inlineReceiptToastText(
        for receipt: CompletionPeekState,
        remainingPendingCount: Int
    ) -> String {
        if remainingPendingCount > 0 {
            return "\(receipt.title) · 剩余 \(remainingPendingCount) 项待确认"
        }
        let trimmedSub = receipt.subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSub.isEmpty else { return receipt.title }
        let clippedSub = trimmedSub.count > 42 ? String(trimmedSub.prefix(41)) + "…" : trimmedSub
        return "\(receipt.title) · \(clippedSub)"
    }

    static func receiptTargetName(from peek: CompletionPeekState) -> String {
        if let badge = nonEmptyTrimmedStatic(peek.receiptBadgeText) {
            let prefixes = ["\(badge) · ", "已放行 · "]
            for prefix in prefixes where peek.title.hasPrefix(prefix) {
                if let rest = nonEmptyTrimmedStatic(String(peek.title.dropFirst(prefix.count))) {
                    return rest
                }
            }
        }
        return nonEmptyTrimmedStatic(peek.projectName)
            ?? nonEmptyTrimmedStatic(peek.title)
            ?? "Agent"
    }

    nonisolated static func makeInteractionTraceData(
        request: InteractionRequest?,
        response: InteractionResponse
    ) -> [String: String] {
        let nonEmpty: (String?) -> String? = { raw in
            guard let raw else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        var data: [String: String] = [
            "action": "respond_to_interaction",
            "interactionAction": response.action.rawValue,
            "requestId": response.requestId,
        ]
        if let agentType = nonEmpty(request?.agentType) {
            data["agentType"] = agentType
        }
        if let projectName = nonEmpty(request?.projectName) {
            data["projectName"] = projectName
        }
        if let cwd = nonEmpty(request?.cwd) {
            data["cwd"] = cwd
        }
        if let toolName = nonEmpty(request?.toolName) {
            data["toolName"] = toolName
        }
        if let headline = nonEmpty(request?.brief?.headline) {
            data["headline"] = headline
        }
        if let policyRuleLabel = nonEmpty(request?.policyRuleLabel) {
            data["policyRuleLabel"] = policyRuleLabel
        }
        if let rawCommand = nonEmpty(request?.command) {
            let singleLine = rawCommand
                .components(separatedBy: .whitespacesAndNewlines)
                .filter { !$0.isEmpty }
                .joined(separator: " ")
            if !singleLine.isEmpty {
                data["commandPreview"] = singleLine.count > 240
                    ? String(singleLine.prefix(240))
                    : singleLine
            }
        }
        if let diffFileCount = response.diffFileCount {
            data["diffFileCount"] = String(diffFileCount)
        }
        if let hasPrePushWarning = response.hasPrePushWarning {
            data["hasPrePushWarning"] = hasPrePushWarning ? "true" : "false"
        }
        if let reason = nonEmpty(response.reason) {
            data["reason"] = reason.count > 200 ? String(reason.prefix(200)) : reason
        }
        return data
    }

    /// 把用户在灵动岛上的裁决回给 daemon，并乐观地把卡片从队列里摘掉。
    /// - `fallbackNative`：交回原窗口处理，只给一枚轻量 Toast，不假装「已处理」。
    public func respondToInteraction(_ response: InteractionResponse) {
        let existingRequest = pendingInteractions.first(where: { $0.requestId == response.requestId })
        AppTraceRecorder.shared.record(
            "user_action",
            data: Self.makeInteractionTraceData(request: existingRequest, response: response)
        )
        let matchedWorkspace = existingRequest.flatMap { owningWorkspace(for: $0) }
        let wasExpanded = isExpanded
        let shouldAutoCollapse = autoExpandedForInteraction && !isPinned

        client.send(.interactionResponse(response))
        recordUserRespondedInteraction(response.requestId)
        if response.action == .fallbackNative {
            workspaceIdBeforeInteractionAutoFocus = nil
            recentActionReceipt = nil
            if response.requestId.hasPrefix(Self.nativeAxRequestPrefix) {
                axApprovalBridge?.recordOpenHostCooldown(for: response.requestId)
            }
        } else {
            recordRecentlyRespondedInteraction(for: existingRequest)
        }
        pendingInteractions.removeAll { $0.requestId == response.requestId }
        remoteNotifiedByRequestId.removeValue(forKey: response.requestId)
        if focusedInteractionRequestId == response.requestId { focusedInteractionRequestId = nil }
        if transientAlertBanner?.requestId == response.requestId {
            dismissTransientAlertBanner()
        }
        pruneExpiredInteractionsShallow()
        reconcileDisplayedSnapshots()

        let receiptPeek = Self.makeInteractionReceiptPeek(
            request: existingRequest,
            workspace: matchedWorkspace,
            response: response,
            isConnected: isConnected
        )
        if let receiptPeek {
            recentActionReceipt = receiptPeek
            let willBeCollapsedAfterAction = pendingInteractions.isEmpty && (!wasExpanded || shouldAutoCollapse)
            if willBeCollapsedAfterAction {
                presentCompletionPeek(receiptPeek)
            } else {
                showToast(
                    Self.inlineReceiptToastText(
                        for: receiptPeek,
                        remainingPendingCount: pendingInteractions.count
                    )
                )
            }
        }

        autoCollapseIfInteractionsCleared()
        if response.action != .fallbackNative {
            restoreWorkspaceAfterInteractionsIfNeeded()
        }
        syncInteractionBanner()
        if response.action == .fallbackNative {
            showToast("已交回原窗口处理")
        }
    }

    func rearmInteraction(_ requestId: String) {
        seenInteractionIds.remove(requestId)
        userRespondedInteractionIds.remove(requestId)
    }

    private func recordUserRespondedInteraction(_ requestId: String) {
        guard !requestId.isEmpty else { return }
        if userRespondedInteractionIds.count >= 200 {
            let activeIds = Set(pendingInteractions.map(\.requestId))
            userRespondedInteractionIds = userRespondedInteractionIds.intersection(activeIds)
            if userRespondedInteractionIds.count >= 200 {
                userRespondedInteractionIds.removeAll()
            }
        }
        userRespondedInteractionIds.insert(requestId)
    }

    public func updateAntigravityAXHealth(_ status: AdapterHealthStatus?) {
        guard antigravityAXHealth != status else { return }
        antigravityAXHealth = status
    }

    public func effectiveAdapterHealth(for source: AgentSourceStatus) -> AdapterHealthStatus? {
        guard source.id == ManagedAgentSourceId.antigravity.rawValue else {
            return source.adapterHealth
        }
        if let axHealth = antigravityAXHealth, axHealth.isDegraded {
            if axHealth.state == .permissionDenied || source.adapterHealth?.isDegraded != true {
                return axHealth
            }
        }
        return source.adapterHealth ?? antigravityAXHealth
    }

    private func currentFrontmostIdentity() -> (bundleId: String, appName: String) {
        if let override = frontmostAppOverrideForTesting {
            return (
                (override.bundleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                (override.appName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            )
        }
        let frontmost = NSWorkspace.shared.frontmostApplication
        return (
            (frontmost?.bundleIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
            (frontmost?.localizedName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        )
    }

    private func isAntigravityFrontmostNow() -> Bool {
        let (bundleId, appName) = currentFrontmostIdentity()
        return bundleId.contains("antigravity") || appName.contains("antigravity")
    }

    func updateAntigravityMountObservation(
        mountedCleanSessionIds: Set<String>,
        allMountedSessionIds: Set<String> = [],
        mountedApprovalSessionIds: Set<String> = [],
        isTurboMode: Bool,
        now: Date = Date()
    ) {
        let resolvedAllMountedSessionIds: Set<String>
        if !allMountedSessionIds.isEmpty {
            lastNonEmptyMountedAntigravityIds = allMountedSessionIds
            lastNonEmptyMountedAntigravityAt = now
            resolvedAllMountedSessionIds = allMountedSessionIds
        } else if isAntigravityFrontmostNow(),
                  !lastNonEmptyMountedAntigravityIds.isEmpty,
                  let lastObservedAt = lastNonEmptyMountedAntigravityAt,
                  now.timeIntervalSince(lastObservedAt) <= Self.mountedAntigravityEmptyDebounceSeconds {
            resolvedAllMountedSessionIds = lastNonEmptyMountedAntigravityIds
        } else {
            lastNonEmptyMountedAntigravityIds = []
            lastNonEmptyMountedAntigravityAt = nil
            resolvedAllMountedSessionIds = []
        }

        let mountedAllChanged = allMountedAntigravitySessionIds != resolvedAllMountedSessionIds
        let changed = mountedCleanAntigravitySessionIds != mountedCleanSessionIds
            || mountedApprovalAntigravitySessionIds != mountedApprovalSessionIds
            || isAntigravityTurboMode != isTurboMode
        mountedCleanAntigravitySessionIds = mountedCleanSessionIds
        allMountedAntigravitySessionIds = resolvedAllMountedSessionIds
        mountedApprovalAntigravitySessionIds = mountedApprovalSessionIds
        isAntigravityTurboMode = isTurboMode
        if changed || mountedAllChanged {
            reconcileDisplayedSnapshots()
            evaluateAlertBanners()
            evaluateWaitingUserAutoExpand()
        }
        if mountedAllChanged {
            pushClientFocusState(now: now)
        }
    }

    func setMockAntigravityScanObservationForTesting(
        mountedConversationIds: Set<String>,
        isTurboModeDetected: Bool
    ) {
        axApprovalBridge?.skipLiveAXTreeScanForTesting = true
        axApprovalBridge?.mockScanObservationForTesting = (mountedConversationIds, isTurboModeDetected)
    }

    func setMockAccessibilityTrustedForTesting(_ trusted: Bool?) {
        axApprovalBridge?.mockAccessibilityTrustedForTesting = trusted
    }

    var axApprovalBridgeForTesting: AntigravityAXApprovalBridge? {
        axApprovalBridge
    }

    func isInteractionSeenForTesting(_ requestId: String) -> Bool {
        seenInteractionIds.contains(requestId)
    }

    func triggerAntigravityScanNowForTesting() {
        axApprovalBridge?.triggerImmediateScan()
    }

    func setBackgroundSynthesisDwellSecondsForTesting(_ seconds: TimeInterval) {
        axApprovalBridge?.backgroundSynthesisDwellSeconds = seconds
    }

    func backgroundSynthesisDwellSecondsForTesting() -> TimeInterval {
        axApprovalBridge?.backgroundSynthesisDwellSeconds ?? 0
    }

    /// 同步 Antigravity 原生 AX 授权确认卡：只更新 `"agy-ax:"` 前缀项，完整保留 Daemon/Hook 请求。
    func syncNativeAxInteractions(
        _ activeAxRequests: [InteractionRequest],
        suppressedByForeground: Bool = false
    ) {
        let currentAx = pendingInteractions.filter {
            $0.requestId.hasPrefix(Self.nativeAxRequestPrefix)
        }
        let activeAxIds = Set(activeAxRequests.map(\.requestId))
        var resurfacedFromForeground = Set<String>()
        if !suppressedByForeground {
            resurfacedFromForeground = foregroundSuppressedNativeAxIds.intersection(activeAxIds)
            let staleSuppressed = foregroundSuppressedNativeAxIds.subtracting(activeAxIds)
            if !staleSuppressed.isEmpty {
                seenInteractionIds.subtract(staleSuppressed)
                userRespondedInteractionIds.subtract(staleSuppressed)
            }
            if !resurfacedFromForeground.isEmpty {
                // 切回 AGY 未点确认又再次切走时，释放 seen 状态让灵动岛可靠重新弹出（静默重弹不重复播音效）。
                seenInteractionIds.subtract(resurfacedFromForeground)
            }
            foregroundSuppressedNativeAxIds.removeAll()
        }

        guard currentAx != activeAxRequests else {
            if !suppressedByForeground {
                userRespondedInteractionIds = userRespondedInteractionIds.filter {
                    !$0.hasPrefix(Self.nativeAxRequestPrefix) || activeAxIds.contains($0)
                }
            }
            return
        }

        let nonAx = pendingInteractions.filter {
            !$0.requestId.hasPrefix(Self.nativeAxRequestPrefix)
        }
        let previousAxIds = Set(currentAx.map(\.requestId))

        if suppressedByForeground {
            let suppressedIds = previousAxIds.subtracting(activeAxIds)
            foregroundSuppressedNativeAxIds.formUnion(suppressedIds)
        } else {
            for resolvedId in previousAxIds where !activeAxIds.contains(resolvedId) {
                seenInteractionIds.remove(resolvedId)
                userRespondedInteractionIds.remove(resolvedId)
            }
            if userRespondedInteractionIds.count > 200 {
                userRespondedInteractionIds = userRespondedInteractionIds.intersection(activeAxIds)
            }
        }
        let newlyAdded = activeAxRequests.filter { !previousAxIds.contains($0.requestId) }

        pendingInteractions = nonAx + activeAxRequests

        if let focused = focusedInteractionRequestId,
           focused.hasPrefix(Self.nativeAxRequestPrefix),
           !activeAxIds.contains(focused) {
            focusedInteractionRequestId = nil
        }
        if let bannerId = transientAlertBanner?.requestId,
           bannerId.hasPrefix(Self.nativeAxRequestPrefix),
           !activeAxIds.contains(bannerId) {
            dismissTransientAlertBanner()
        }

        reconcileDisplayedSnapshots()
        if !newlyAdded.isEmpty {
            handleNewPendingInteractions(newlyAdded, quietResurfaceIds: resurfacedFromForeground)
        }
        autoCollapseIfInteractionsCleared()
        restoreWorkspaceAfterInteractionsIfNeeded()
        syncInteractionBanner()
    }

    /// 用户在灵动岛卡片上点击原生 AX 授权按钮后，乐观移除卡片并异步驱动宿主 AX 元素（或直达原面板）。
    public func respondToNativeAxInteraction(
        requestId: String,
        choice: NativeAxApprovalChoice
    ) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "respond_native_ax_interaction",
                "choice": choice.rawValue,
            ]
        )

        let existingRequest = pendingInteractions.first(where: { $0.requestId == requestId })
        let matchedWorkspace = existingRequest.flatMap { owningWorkspace(for: $0) }
        let wasExpanded = isExpanded
        let shouldAutoCollapse = autoExpandedForInteraction && !isPinned

        if choice == .openPanel {
            workspaceIdBeforeInteractionAutoFocus = nil
            recentActionReceipt = nil
        } else {
            recordRecentlyRespondedInteraction(for: existingRequest)
        }
        recordUserRespondedInteraction(requestId)
        pendingInteractions.removeAll { $0.requestId == requestId }
        remoteNotifiedByRequestId.removeValue(forKey: requestId)
        seenInteractionIds.remove(requestId)
        if focusedInteractionRequestId == requestId { focusedInteractionRequestId = nil }
        if transientAlertBanner?.requestId == requestId {
            dismissTransientAlertBanner()
        }
        pruneExpiredInteractionsShallow()
        reconcileDisplayedSnapshots()

        let receiptPeek = Self.makeNativeAxReceiptPeek(
            request: existingRequest,
            workspace: matchedWorkspace,
            choice: choice
        )
        if let receiptPeek {
            recentActionReceipt = receiptPeek
            let willBeCollapsedAfterAction = pendingInteractions.isEmpty && (!wasExpanded || shouldAutoCollapse)
            if willBeCollapsedAfterAction {
                presentCompletionPeek(receiptPeek)
            } else {
                showToast(
                    Self.inlineReceiptToastText(
                        for: receiptPeek,
                        remainingPendingCount: pendingInteractions.count
                    )
                )
            }
        }

        autoCollapseIfInteractionsCleared()
        if choice != .openPanel {
            restoreWorkspaceAfterInteractionsIfNeeded()
        }
        syncInteractionBanner()

        if choice == .openPanel {
            axApprovalBridge?.recordOpenHostCooldown(for: requestId)
            let candidateIds: [String]
            if let req = existingRequest, !req.sessionId.isEmpty {
                candidateIds = [req.sessionId]
            } else {
                candidateIds = []
            }
            activateSessionPanel(
                sessionIds: candidateIds,
                projectName: existingRequest?.projectName ?? selectedWorkspace?.projectName ?? "",
                cwd: existingRequest?.cwd ?? selectedWorkspace?.cwd ?? "",
                agentType: existingRequest?.agentType ?? "antigravity",
                terminal: existingRequest?.terminal
            )
            showToast("已交回原窗口处理")
            return
        }

        Task { @MainActor [weak self] in
            await self?.axApprovalBridge?.performChoice(choice, for: requestId)
        }
    }

    public func handleNativeAxApprovalOutcome(
        requestId: String,
        choice: NativeAxApprovalChoice,
        outcome: NativeAxDirectClickOutcome
    ) {
        switch outcome {
        case .succeeded:
            if isExpanded {
                let toastText: String
                switch choice {
                case .allowOnce:
                    toastText = "已静默放行 ✓"
                case .allowAlways:
                    toastText = "已设为原窗口永久允许 ✓"
                case .deny:
                    toastText = "已静默拒绝 ✓"
                case .openPanel:
                    toastText = "已交回原窗口处理"
                }
                showToast(toastText)
            }
        case .cardAlreadyGone:
            if isExpanded {
                showToast("原确认卡已处理 ✓")
            }
        case .fellBackToHostWindow:
            let base = (completionPeek?.actionRequestId == requestId ? completionPeek : nil)
                ?? (recentActionReceipt?.actionRequestId == requestId ? recentActionReceipt : nil)
            if !isExpanded {
                let target = base.map(Self.receiptTargetName(from:)) ?? "原窗口"
                let warnPeek = CompletionPeekState(
                    id: "ax-fallback:\(requestId):\(UUID().uuidString)",
                    workspaceId: base?.workspaceId ?? "",
                    externalTaskId: base?.externalTaskId,
                    agentType: base?.agentType ?? "antigravity",
                    title: "请原窗口确认 · \(target)",
                    subtitle: "后台点击未生效，已为你切回原窗口",
                    completedCount: 1,
                    remainingBusyCount: base?.remainingBusyCount ?? currentRemainingBusyCount,
                    tone: .warn,
                    cwd: base?.cwd ?? "",
                    sessionId: base?.sessionId ?? "",
                    projectName: base?.projectName ?? target,
                    terminal: base?.terminal,
                    externalUrl: base?.externalUrl,
                    kind: .actionReceipt,
                    actionRequestId: requestId,
                    receiptBadgeText: "已切原窗口",
                    receiptSymbolName: "arrow.up.forward.circle.fill",
                    customLingerSeconds: 3.0
                )
                recentActionReceipt = warnPeek
                presentCompletionPeek(warnPeek)
            } else {
                showToast("后台点击未生效，已切回原窗口确认")
            }
        }
    }

    private func syncAxApprovalBridgePolling() {
        axApprovalBridge?.syncPollingState(isStoreRunning: isRunning)
        guard isRunning else { return }
        if autoRetryEnabled, hasRecentRetryableAntigravitySession(withinMs: 90_000) {
            axApprovalBridge?.triggerImmediateScan()
        }
    }

    func setConnectedRunningForTesting(_ running: Bool) {
        isRunning = running
        isConnected = running
        if !running {
            lastSentFocusSignature = nil
            lastSentFocusAt = nil
            lastSentWorkspaceDisplayConfigSignature = nil
            clearInFlightCheckpointRequests()
            clearInFlightHeadlessControlRequests()
            clearInFlightImmuneFeedbackRequests()
        }
        axApprovalBridge?.skipLiveAXTreeScanForTesting = true
        syncAxApprovalBridgePolling()
    }

    func hasWaitingUserNeedingImmediateAxScan() -> Bool {
        rawSessions.contains { session in
            guard session.isActive,
                  session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity",
                  session.liveState == .waitingUser else {
                return false
            }
            if let parent = session.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !parent.isEmpty {
                return false
            }
            let toolName = session.activeTool?.toolName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            let waitingPrompt = session.waitingPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if toolName.contains("ask_question") || toolName.contains("ask_user") || waitingPrompt == "等待你回答问题" {
                return false
            }
            let hasUnexpiredPending = pendingInteractions.contains { request in
                !request.isExpired() && request.sessionId == session.sessionId
            }
            return !hasUnexpiredPending
        }
    }

    private func triggerImmediateAxScanIfWaitingUserNeeded() {
        guard isRunning, hasWaitingUserNeedingImmediateAxScan() else { return }
        axApprovalBridge?.triggerImmediateScan()
    }

    func hasRecentRetryableAntigravitySession(
        withinMs: Double = 90_000,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> Bool {
        let minTimestampMs = appStartedAtMs - 15_000

        for session in sessions {
            guard session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity",
                  session.lastActivityAt >= minTimestampMs,
                  (nowMs - session.lastActivityAt) < withinMs,
                  let lastTurn = session.projection.turns.last,
                  !lastTurn.isRunning,
                  let attr = lastTurn.stopAttribution,
                  attr.retryable == true,
                  attr.kind == "llm_api_error" else {
                continue
            }
            return true
        }

        for workspace in workspaces {
            for wave in workspace.waves where !wave.isRunning {
                guard let attr = wave.stopAttribution,
                      attr.retryable == true,
                      attr.kind == "llm_api_error" else {
                    continue
                }
                let matchedSession = sessions.first(where: { $0.sessionId == wave.primarySessionId })
                let isAntigravity = (wave.orchestratorAgentType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity")
                    || wave.agentTypes.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity" })
                    || wave.workers.contains(where: { $0.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity" })
                    || (matchedSession?.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity")
                guard isAntigravity else { continue }
                let activityMs = matchedSession?.lastActivityAt ?? (wave.endedAt ?? wave.startedAt)
                if activityMs >= minTimestampMs && (nowMs - activityMs) < withinMs {
                    return true
                }
            }
        }

        return false
    }

    /// 当前选中项目下的待处理交互（没有就回落整队）。卡片 pager 与冒泡共用这个口径。
    public var pendingInteractionsForSelectedWorkspace: [InteractionRequest] {
        guard let workspace = selectedWorkspace else { return pendingInteractions }
        let matched = pendingInteractions.filter { Self.interaction($0, belongsTo: workspace) }
        return matched.isEmpty ? pendingInteractions : matched
    }

    /// 过期请求清扫（显示时 / 每 5 秒各做一次，绝不让僵尸卡片长期占位）。
    public func pruneExpiredInteractions() {
        guard !pendingInteractions.isEmpty else { return }
        let expiredIds = pendingInteractions.filter { $0.isExpired() }.map(\.requestId)
        guard !expiredIds.isEmpty else { return }
        let expiredSet = Set(expiredIds)
        pendingInteractions.removeAll { expiredSet.contains($0.requestId) }
        for id in expiredIds {
            remoteNotifiedByRequestId.removeValue(forKey: id)
        }
        reconcileDisplayedSnapshots()
        autoCollapseIfInteractionsCleared()
        restoreWorkspaceAfterInteractionsIfNeeded()
        syncInteractionBanner()
    }

    /// 收到 `interaction_prompt`：按 requestId 去重插入（daemon 重发同一请求不重复弹卡）。
    public func enqueueInteraction(_ request: InteractionRequest) {
        pendingInteractions.removeAll { $0.requestId == request.requestId }
        if !request.isExpired() {
            pendingInteractions.append(request)
            reconcileDisplayedSnapshots()
            handleNewPendingInteractions([request])
        } else {
            reconcileDisplayedSnapshots()
        }
        autoCollapseIfInteractionsCleared()
        restoreWorkspaceAfterInteractionsIfNeeded()
        syncInteractionBanner()
    }

    /// 收到 `interaction_resolved`：卡片立即消失；最后一张处理完时冒泡一并收回。
    public func removeInteraction(_ requestId: String) {
        guard !requestId.isEmpty else { return }
        seenInteractionIds.remove(requestId)
        remoteNotifiedByRequestId.removeValue(forKey: requestId)
        pendingInteractions.removeAll { $0.requestId == requestId }
        if focusedInteractionRequestId == requestId { focusedInteractionRequestId = nil }
        if transientAlertBanner?.requestId == requestId {
            dismissTransientAlertBanner()
        }
        reconcileDisplayedSnapshots()
        autoCollapseIfInteractionsCleared()
        restoreWorkspaceAfterInteractionsIfNeeded()
        syncInteractionBanner()
    }

    /// 对从未见过且未过期的交互请求，立即聚焦对应工作区并自动展开灵动岛。
    private func handleNewPendingInteractions(
        _ newRequests: [InteractionRequest],
        quietResurfaceIds: Set<String> = []
    ) {
        let fresh = newRequests.filter { !$0.isExpired() && !seenInteractionIds.contains($0.requestId) }
        guard !fresh.isEmpty else { return }

        if seenInteractionIds.count > 200 {
            seenInteractionIds = Set(pendingInteractions.map(\.requestId))
        }
        for request in fresh {
            seenInteractionIds.insert(request.requestId)
        }

        let lead = fresh[0]
        focusedInteractionRequestId = lead.requestId
        if let workspace = owningWorkspace(for: lead),
           displayWorkspaces.contains(where: { $0.id == workspace.id }) {
            focusWorkspaceForInteraction(workspace.id)
        }
        let hasBrandNewSoundCandidate = fresh.contains { !quietResurfaceIds.contains($0.requestId) }
        if hasBrandNewSoundCandidate {
            playSoundIfAllowed(.approval)
        }

        let hasMandatoryFresh = fresh.contains(where: \.requiresMandatoryConfirmation)
        // Vigil 内置门禁在宿主内不存在原生弹窗，即便关闭了常规「审批自动展开」也必须强制弹出等待确认。
        if autoExpandOnApproval || hasMandatoryFresh {
            if drawerMode != .runtime {
                drawerMode = .runtime
            }
            lastAutoExpandAt = Date()
            if !isExpanded {
                autoExpandedForInteraction = true
                setExpanded(true)
            } else if autoExpandedForWaitingUser {
                // 此前由 waitingUser 自动弹开，随后真实审批卡落地：升级为交互自动展开，
                // 操作完审批后立刻一步回缩，避免先删卡再等 daemon 清 waitingUser 才二次收起。
                autoExpandedForInteraction = true
                autoExpandedForWaitingUser = false
            }
            if hasMandatoryFresh {
                onMandatoryApprovalAttentionRequested?()
            }
        }
    }

    /// 当待处理交互全部清空且当前是由交互自动展开（未钉住）时，自动收起灵动岛。
    private func autoCollapseIfInteractionsCleared() {
        pruneExpiredInteractionsShallow()
        guard pendingInteractions.isEmpty, autoExpandedForInteraction, !isPinned else { return }
        autoExpandedForInteraction = false
        setExpanded(false)
    }

    /// 若因交互自动聚焦切换过工作区且交互队列已清空，自动恢复到聚焦前的工作区。
    /// 若面板此刻正处于视觉展开态或收起动画途中（`!isExpanded && (visualExpanded || isAnimatingExpansion)`），
    /// 则暂缓到收起动画落稳后由 `completePendingWorkspaceRestoreAfterCollapseIfNeeded()` 执行，
    /// 避免在收起第 0 帧卸载/重建整棵抽屉工作区子树引起掉帧。
    private func restoreWorkspaceAfterInteractionsIfNeeded() {
        guard pendingInteractions.isEmpty,
              let saved = workspaceIdBeforeInteractionAutoFocus else {
            return
        }
        if !isExpanded && (visualExpanded || isAnimatingExpansion) {
            return
        }
        workspaceIdBeforeInteractionAutoFocus = nil
        if let workspace = workspaces.first(where: { $0.id == saved }) {
            applyWorkspaceSelection(workspace)
        }
    }

    /// 供 `NotchPanelController` 在收起动画落稳后调用：完成收起前暂缓的工作区自动恢复。
    func completePendingWorkspaceRestoreAfterCollapseIfNeeded() {
        guard !isExpanded, !visualExpanded, !isAnimatingExpansion else { return }
        restoreWorkspaceAfterInteractionsIfNeeded()
    }

    private func recordRecentlyRespondedInteraction(for request: InteractionRequest?, now: Date = Date()) {
        recentlyRespondedInteractionAtBySession = recentlyRespondedInteractionAtBySession.filter {
            now.timeIntervalSince($0.value) <= Self.recentlyRespondedWaitingGraceSeconds
        }
        guard let request else { return }
        let sid = request.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sid.isEmpty && sid.lowercased() != "unknown" {
            recentlyRespondedInteractionAtBySession[sid] = now
        }
        let cwd = request.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cwd.isEmpty {
            recentlyRespondedInteractionAtBySession["cwd:\(cwd)"] = now
        }
    }

    public func hasRecentlyRespondedInteraction(for wave: WorkWave, now: Date = Date()) -> Bool {
        recentlyRespondedInteractionAtBySession = recentlyRespondedInteractionAtBySession.filter {
            now.timeIntervalSince($0.value) <= Self.recentlyRespondedWaitingGraceSeconds
        }
        guard !recentlyRespondedInteractionAtBySession.isEmpty else { return false }

        let candidateIds = ([wave.primarySessionId] + wave.workers.map(\.sessionId))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if candidateIds.contains(where: { recentlyRespondedInteractionAtBySession[$0] != nil }) {
            return true
        }
        if let wsCwd = workspaces.first(where: { ws in
            ws.waves.contains(where: { $0.id == wave.id })
        })?.cwd.trimmingCharacters(in: .whitespacesAndNewlines),
           !wsCwd.isEmpty,
           recentlyRespondedInteractionAtBySession["cwd:\(wsCwd)"] != nil {
            return true
        }
        return false
    }

    /// 交互冒泡的唯一入口：»有请求 + 收起态« 时常驻冒泡；其余情况不冒。
    private func syncInteractionBanner() {
        pruneExpiredInteractionsShallow()

        guard !pendingInteractions.isEmpty else {
            if transientAlertBanner?.isInteraction == true { dismissTransientAlertBanner() }
            interactionSweepTask?.cancel()
            interactionSweepTask = nil
            return
        }

        startInteractionSweepIfNeeded()

        // 展开态：置顶交互卡就在眼前，不再用冒泡重复刷屏。
        guard !isExpanded else { return }
        guard let request = preferredInteractionRequest() else { return }
        presentInteractionBanner(for: request)
    }

    /// 与 `pruneExpiredInteractions` 同口径，但不递归回调（供 sync 内部使用）。
    private func pruneExpiredInteractionsShallow() {
        guard !pendingInteractions.isEmpty else { return }
        let expiredIds = pendingInteractions.filter { $0.isExpired() }.map(\.requestId)
        guard !expiredIds.isEmpty else { return }
        let expiredSet = Set(expiredIds)
        pendingInteractions.removeAll { expiredSet.contains($0.requestId) }
        for id in expiredIds {
            remoteNotifiedByRequestId.removeValue(forKey: id)
        }
    }

    /// 冒泡优先选中的项目里的请求，其次队列里的第一条。
    private func preferredInteractionRequest() -> InteractionRequest? {
        guard !pendingInteractions.isEmpty else { return nil }
        if let bannerRequestId = transientAlertBanner?.requestId,
           let existing = pendingInteractions.first(where: { $0.requestId == bannerRequestId }) {
            return existing
        }
        if let workspace = selectedWorkspace,
           let matched = pendingInteractions.first(where: { Self.interaction($0, belongsTo: workspace) }) {
            return matched
        }
        return pendingInteractions.first
    }

    /// 常驻交互冒泡：不设 6 秒自动清除，一直滴到用户处理或请求过期。
    private func presentInteractionBanner(for request: InteractionRequest) {
        let isMandatory = request.requiresMandatoryConfirmation
        let mandatoryLabel: String = {
            if let rule = request.policyRuleLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rule.isEmpty {
                return "🔒 需确认 · \(rule)"
            }
            return "🔒 需确认 · 门禁拦截"
        }()
        let message = isMandatory
            ? mandatoryLabel
            : (request.kind == .permission ? "✋ 权限确认" : "✋ 等待选择")
        let banner = AlertBannerState(
            id: "interaction:\(request.requestId)",
            workspaceId: workspaceId(for: request),
            projectName: request.displayProjectName,
            message: message,
            isCritical: isMandatory,
            isInteraction: true,
            requestId: request.requestId
        )
        // 已经在冒同一张请求：不重复写 state（避免每次快照都无谓触发重绘）。
        guard transientAlertBanner != banner else { return }
        alertBannerGeneration += 1
        alertBannerTask?.cancel()
        alertBannerTask = nil
        transientAlertBanner = banner
    }

    /// 请求归属的项目：按 sessionId / cwd（含外部无头托管工作目录）/ 项目名与子任务树对齐。
    public func owningWorkspace(for request: InteractionRequest) -> WorkspaceSummary? {
        if let visible = displayWorkspaces.first(where: { Self.interaction(request, belongsTo: $0) }) {
            return visible
        }
        return allDeduplicatedWorkspaces.first(where: { Self.interaction(request, belongsTo: $0) })
            ?? workspaces.first(where: { Self.interaction(request, belongsTo: $0) })
    }

    private func workspaceId(for request: InteractionRequest) -> String {
        owningWorkspace(for: request)?.id ?? ""
    }

    static func interaction(_ request: InteractionRequest, belongsTo workspace: WorkspaceSummary) -> Bool {
        // 1. 按 sessionId 精准匹配（解决多子任务如 TRA-1851 挂在 TRA-1847 下的归属）
        let sid = request.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sid.isEmpty, sid.lowercased() != "unknown" {
            if workspace.primarySessionId == sid {
                return true
            }
            if workspace.waves.contains(where: { wave in
                wave.primarySessionId == sid || wave.workers.contains(where: { $0.sessionId == sid })
            }) {
                return true
            }
        }

        // 2. 按 cwd 匹配（含托管工作区 <ws>/<task> 路径映射）
        let reqCwd = request.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let wsCwd = workspace.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !reqCwd.isEmpty {
            if !wsCwd.isEmpty, reqCwd == wsCwd {
                return true
            }
            if let externalWorkdir = extractExternalWorkdirKey(reqCwd) {
                if let reqCtx = workspace.externalTaskRequirement,
                   externalTaskContext(
                    reqCtx,
                    matchesPathWorkspaceId: externalWorkdir.workspaceId,
                    taskShortId: externalWorkdir.taskShortId
                   ) {
                    return true
                }
                if workspace.waves.contains(where: { wave in
                    guard let waveTask = wave.externalTask else { return false }
                    return externalTaskContext(
                        waveTask,
                        matchesPathWorkspaceId: externalWorkdir.workspaceId,
                        taskShortId: externalWorkdir.taskShortId,
                        fallbackWorkspaceId: workspace.externalTaskRequirement?.workspaceId
                    )
                }) {
                    return true
                }
            }
        }

        // 3. 按项目名 / 任务编号匹配（过滤 workdir 噪声）
        let project = request.displayProjectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !project.isEmpty, project.lowercased() != "workdir" {
            if project == workspace.projectName {
                return true
            }
            var identifiers: [String] = []
            if let rootId = workspace.externalTaskRequirement?.rootIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rootId.isEmpty {
                identifiers.append(rootId)
            }
            if let id = workspace.externalTaskRequirement?.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
               !id.isEmpty {
                identifiers.append(id)
            }
            if let tree = workspace.externalTaskRequirement?.issueTree {
                for node in tree {
                    let nodeId = node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !nodeId.isEmpty {
                        identifiers.append(nodeId)
                    }
                }
            }
            for wave in workspace.waves {
                if let id = wave.externalTask?.identifier?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
                    identifiers.append(id)
                }
                if let rootId = wave.externalTask?.rootIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines), !rootId.isEmpty {
                    identifiers.append(rootId)
                }
            }
            if identifiers.contains(where: { project.localizedCaseInsensitiveContains($0) }) {
                return true
            }
        }

        return false
    }

    private static func extractExternalWorkdirKey(_ cwd: String) -> (workspaceId: String, taskShortId: String)? {
        let components = cwd.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard let markerIdx = components.firstIndex(where: { $0.lowercased() == "multica_workspaces" }),
              markerIdx + 2 < components.count else {
            return nil
        }
        let wsId = components[markerIdx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
        let task = components[markerIdx + 2].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !wsId.isEmpty, !task.isEmpty else {
            return nil
        }
        return (wsId, task)
    }

    private static func externalTaskContext(
        _ ctx: ExternalTaskContext,
        matchesPathWorkspaceId pathWsId: String,
        taskShortId pathTask: String,
        fallbackWorkspaceId: String? = nil
    ) -> Bool {
        let ctxWsId = (ctx.workspaceId ?? fallbackWorkspaceId)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let ctxWsId, !ctxWsId.isEmpty,
              ctxWsId.caseInsensitiveCompare(pathWsId) == .orderedSame else {
            return false
        }
        if let shortId = ctx.taskShortId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !shortId.isEmpty,
           shortId.caseInsensitiveCompare(pathTask) == .orderedSame {
            return true
        }
        if matchesTaskToken(pathTask, againstIssueId: ctx.issueId) {
            return true
        }
        if let rootIssueId = ctx.rootIssueId,
           matchesTaskToken(pathTask, againstIssueId: rootIssueId) {
            return true
        }
        if let tree = ctx.issueTree,
           tree.contains(where: { matchesTaskToken(pathTask, againstIssueId: $0.id) }) {
            return true
        }
        return false
    }

    private static func matchesTaskToken(_ token: String, againstIssueId rawIssueId: String) -> Bool {
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedIssueId = rawIssueId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedToken.isEmpty, !trimmedIssueId.isEmpty else { return false }
        if trimmedIssueId.caseInsensitiveCompare(trimmedToken) == .orderedSame {
            return true
        }
        return trimmedToken.count >= 6
            && trimmedIssueId.lowercased().hasPrefix(trimmedToken.lowercased())
    }

    /// 每 5 秒扫一次过期请求（只在真有请求时跑，处理完自动停）。
    private func startInteractionSweepIfNeeded() {
        guard interactionSweepTask == nil, !pendingInteractions.isEmpty else { return }
        interactionSweepTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(
                    nanoseconds: UInt64(Self.interactionSweepIntervalSeconds * 1_000_000_000)
                )
                guard let self, !Task.isCancelled else { return }
                guard !self.pendingInteractions.isEmpty else {
                    self.interactionSweepTask = nil
                    return
                }
                self.pruneExpiredInteractions()
            }
        }
    }

    // MARK: - Derived state

    public var topLevelSessions: [LiveSessionSnapshot] {
        sessions.filter { $0.parentSessionId == nil }
    }

    public func childSessions(of parentId: String) -> [LiveSessionSnapshot] {
        sessions.filter { $0.parentSessionId == parentId }
    }

    public var selectedSession: LiveSessionSnapshot? {
        guard let selectedSessionId else { return nil }
        return sessions.first { $0.sessionId == selectedSessionId }
    }

    public var selectedWorkspace: WorkspaceSummary? {
        guard let selectedWorkspaceId else { return nil }
        return workspaces.first { $0.id == selectedWorkspaceId && isWorkspaceFocused($0) }
    }

    /// 全局面板里真正在跑的 worker 总数：优先使用 daemon 下发的 SSOT `notchState.activeTaskCount`，
    /// 其次严格从 `workspaces` 聚合（绝不越过 workspaces 读 raw sessions），
    /// 仅在旧版 daemon 没有 workspaces 时回落到会话级忙碌计数。
    public var activeWorkerCount: Int {
        if let notch = notchState {
            return notch.activeTaskCount
        }
        if !workspaces.isEmpty {
            let pool = displayWorkspaces
            return pool.reduce(0) { $0 + ($1.isBusy ? max(1, $1.activeWorkerCount) : 0) }
        }
        return sessions.reduce(into: 0) { count, session in
            if session.liveState.isBusy { count += 1 }
        }
    }

    public var overallHealth: HealthLevel {
        var worst = HealthLevel.healthy
        for session in sessions {
            switch session.projection.health {
            case .alert:
                return .alert
            case .watch:
                worst = .watch
            case .healthy:
                continue
            }
        }
        return worst
    }

    public var activeSessionCount: Int {
        sessions.reduce(into: 0) { count, session in
            if session.isActive { count += 1 }
        }
    }

    // MARK: - Message handling

    public func handle(_ message: IpcServerMessage) {
        switch message {
        case let .snapshot(incoming, incomingWorkspaces, usage, incomingInteractions, incomingNotch, incomingAgentSources, incomingHarnessWorkshop, incomingManagedArtifacts, incomingApprovalAudit, incomingDistilledObservability, incomingProjectRetrospective, incomingContextPolicy, incomingOtlpReceiver, incomingCommandSloConfig, _):
            if !hasSyncedFocusFilterOnSnapshot {
                syncFocusFilterToDaemon(force: false)
            }
            applySnapshot(
                sessions: incoming,
                workspaces: incomingWorkspaces,
                llmUsage: usage,
                pendingInteractions: incomingInteractions,
                notch: incomingNotch,
                agentSources: incomingAgentSources,
                harnessWorkshop: incomingHarnessWorkshop,
                managedArtifacts: incomingManagedArtifacts,
                approvalAudit: incomingApprovalAudit,
                distilledObservability: incomingDistilledObservability,
                projectRetrospective: incomingProjectRetrospective,
                contextPolicy: incomingContextPolicy,
                otlpReceiver: incomingOtlpReceiver,
                commandSloConfig: incomingCommandSloConfig
            )

        case let .sessionUpdate(session, incomingWorkspaces, usage, incomingNotch, _):
            var nextSessions = rawSessions
            if let index = nextSessions.firstIndex(where: { $0.sessionId == session.sessionId }) {
                nextSessions[index] = session
            } else {
                nextSessions.append(session)
            }
            let sortedSessions = Self.sortedByRecency(nextSessions)
            if rawSessions != sortedSessions {
                rawSessions = sortedSessions
            }
            if let incomingWorkspaces, rawWorkspaces != incomingWorkspaces {
                rawWorkspaces = incomingWorkspaces
            }
            reconcileDisplayedSnapshots()
            if let usage, llmUsage != usage { llmUsage = usage }
            if let incomingNotch, notchState != incomingNotch { notchState = incomingNotch }
            if selectedSessionId == nil {
                selectedSessionId = session.sessionId
            }
            reconcileWorkspaceSelection()
            reconcileSelection()
            evaluateAlertBanners()
            evaluateWaitingUserAutoExpand()
            evaluateCompletionPeeks()
            syncAxApprovalBridgePolling()
            triggerImmediateAxScanIfWaitingUserNeeded()

        case let .sessionRemoved(sessionId, incomingWorkspaces, incomingNotch, _):
            rawSessions = rawSessions.filter { $0.sessionId != sessionId }
            removeCleanedHygieneSession(sessionId)
            if let incomingWorkspaces {
                rawWorkspaces = incomingWorkspaces
            } else {
                // 老版 daemon 不随移除消息带工作区：把指向该会话的旧波次清掉，
                // 避免 Tab 里残留一个永远点不开的项目。
                rawWorkspaces = rawWorkspaces.filter { $0.primarySessionId != sessionId }
            }
            reconcileDisplayedSnapshots()
            if let incomingNotch, notchState != incomingNotch { notchState = incomingNotch }
            if selectedSessionId == sessionId {
                selectedSessionId = nil
            }
            reconcileWorkspaceSelection()
            reconcileSelection()
            evaluateWaitingUserAutoExpand()
            syncAxApprovalBridgePolling()

        case let .error(text, _):
            showToast("后台服务报错：\(text)")

        case let .interactionPrompt(request, _):
            enqueueInteraction(request)

        case let .interactionResolved(requestId, _, _):
            removeInteraction(requestId)

        case let .assetCandidatesUpdate(
            candidates,
            lastDecision,
            rejectedCandidates,
            distillPolicy,
            migrationNotice,
            legacyAuditFindings,
            idleBudgetStatus,
            liveDistillPrompts,
            unreadCandidateCount,
            unreadCandidateIds,
            distilledObservability,
            totalRejectedCount,
            _
        ):
            applyAssetCandidatesUpdate(
                candidates,
                lastDecision: lastDecision,
                rejectedCandidates: rejectedCandidates,
                distillPolicy: distillPolicy,
                migrationNotice: migrationNotice,
                legacyAuditFindings: legacyAuditFindings,
                idleBudgetStatus: idleBudgetStatus,
                liveDistillPrompts: liveDistillPrompts,
                unreadCandidateCount: unreadCandidateCount,
                unreadCandidateIds: unreadCandidateIds,
                distilledObservability: distilledObservability,
                totalRejectedCount: totalRejectedCount
            )

        case let .assetAiReviewResult(candidateId, ok, review, error, _):
            applyAssetAiReviewResult(candidateId: candidateId, ok: ok, review: review, error: error)

        case let .agentSourcesUpdate(sources, lastResult, _):
            applyAgentSourcesUpdate(sources, lastResult: lastResult)

        case let .harnessWorkshopUpdate(workshop, _):
            applyHarnessWorkshopUpdate(workshop)

        case let .managedArtifactsUpdate(snapshot, lastActionMessage, lastActionOk, _):
            applyManagedArtifactsUpdate(
                snapshot,
                message: lastActionMessage,
                ok: lastActionOk
            )

        case let .costAuditSnapshot(snapshot):
            self.costAudit = snapshot

        case let .llmConfigSnapshot(snapshot, _):
            self.llmConfig = snapshot

        case let .llmConfigSaveResult(requestId, result, _):
            if activeLlmSaveRequestId == nil || activeLlmSaveRequestId == requestId {
                llmSaveTimeoutTask?.cancel()
                llmSaveTimeoutTask = nil
                activeLlmSaveRequestId = nil
                isLlmConfigSaving = false
                lastLlmSaveFeedback = (result.ok, result.message)
                if let nextSnapshot = result.snapshot {
                    llmConfig = nextSnapshot
                }
            }
            if pendingAuthorizeDistillRequestId == requestId {
                pendingAuthorizeDistillRequestId = nil
                authorizeDistillFallbackTask?.cancel()
                authorizeDistillFallbackTask = nil
                if result.ok {
                    triggerDistillScanNow(includeSemanticJudge: true)
                } else {
                    let message = result.message.trimmingCharacters(in: .whitespacesAndNewlines)
                    showToast(message.isEmpty ? "启用模型失败，请稍后重试" : message)
                }
            }

        case let .llmConfigTestResult(requestId, result, _):
            if activeLlmTestRequestId == nil || activeLlmTestRequestId == requestId {
                llmTestTimeoutTask?.cancel()
                llmTestTimeoutTask = nil
                activeLlmTestRequestId = nil
                isLlmConfigTesting = false
                lastLlmTestResult = result
            }

        case let .llmUsageAuditUpdate(audit, _):
            llmUsageAuditTimeoutTask?.cancel()
            llmUsageAuditTimeoutTask = nil
            llmUsageAudit = audit
            isLoadingLlmUsageAudit = false

        case let .immuneTraceDetail(_, ok, traceId, trace, _):
            let trimmedId = traceId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedId.isEmpty {
                loadingImmuneTraceIds.remove(trimmedId)
                immuneTraceTimeoutTasks.removeValue(forKey: trimmedId)?.cancel()
            }
            if ok, let trace {
                let resolvedId = trace.traceId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? trimmedId
                    : trace.traceId
                if !resolvedId.isEmpty {
                    loadingImmuneTraceIds.remove(resolvedId)
                    immuneTraceTimeoutTasks.removeValue(forKey: resolvedId)?.cancel()
                    cacheImmuneTraceDetail(trace, forKey: resolvedId)
                    if trace.userFeedback != "none" || immuneTraceFeedbackById[resolvedId] == nil {
                        setImmuneTraceFeedback(trace.userFeedback, forKey: resolvedId)
                    }
                }
            }

        case let .checklistWaiveResult(_, ok, _, _, message):
            let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
            if ok {
                showToast(trimmed.isEmpty ? "已忽略未完计划提醒 ✓" : trimmed)
            } else if !trimmed.isEmpty {
                showToast(trimmed)
            }

        case let .btwAskChunk(requestId, waveId, seq, delta):
            handleBtwAskChunk(requestId: requestId, waveId: waveId, seq: seq, delta: delta)

        case let .btwAskResult(result):
            handleBtwAskResult(result)

        case let .immuneTraceFeedbackResult(requestId, ok, traceId, feedback, message):
            let trimmedId = traceId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedId.isEmpty else { break }
            var removedMeta: (traceId: String, previousValue: String)? = nil
            if let requestId {
                immuneFeedbackTimeoutTasksByRequestId.removeValue(forKey: requestId)?.cancel()
                removedMeta = immuneFeedbackRequestMetaByRequestId.removeValue(forKey: requestId)
            }
            if removedMeta == nil {
                let matchingReqIds = immuneFeedbackRequestMetaByRequestId
                    .filter { $0.value.traceId == trimmedId }
                    .map(\.key)
                for matchedReqId in matchingReqIds {
                    immuneFeedbackTimeoutTasksByRequestId.removeValue(forKey: matchedReqId)?.cancel()
                    if let meta = immuneFeedbackRequestMetaByRequestId.removeValue(forKey: matchedReqId),
                       removedMeta == nil {
                        removedMeta = meta
                    }
                }
            }
            if ok {
                previousImmuneFeedbackById.removeValue(forKey: trimmedId)
                setImmuneTraceFeedback(feedback, forKey: trimmedId)
                if let existing = immuneTraceDetails[trimmedId] {
                    cacheImmuneTraceDetail(
                        ImmuneTraceDetailDTO(
                            traceId: existing.traceId,
                            timestamp: existing.timestamp,
                            sessionId: existing.sessionId,
                            waveId: existing.waveId,
                            agent: existing.agent,
                            projectKey: existing.projectKey,
                            ruleId: existing.ruleId,
                            category: existing.category,
                            mode: existing.mode,
                            evidence: existing.evidence,
                            counterfactual: existing.counterfactual,
                            userFeedback: feedback,
                            feedbackNote: existing.feedbackNote,
                            feedbackAt: existing.feedbackAt
                        ),
                        forKey: trimmedId
                    )
                }
                reconcileHygieneSessionAuditFeedback(
                    traceId: trimmedId,
                    feedback: ImmuneUserFeedback(rawValue: feedback)
                )
            } else {
                let fallbackPrevious = previousImmuneFeedbackById.removeValue(forKey: trimmedId)
                if let previous = removedMeta?.previousValue ?? fallbackPrevious {
                    setImmuneTraceFeedback(previous, forKey: trimmedId)
                } else {
                    removeImmuneTraceFeedback(forKey: trimmedId)
                }
                let trimmedMsg = message.trimmingCharacters(in: .whitespacesAndNewlines)
                showToast(trimmedMsg.isEmpty ? "误报反馈提交失败，请稍后重试" : "反馈未保存：\(trimmedMsg)")
            }

        case let .approvalAuditUpdate(audit, lastRuleNotice, _):
            self.approvalAudit = audit
            self.lastApprovalRuleNotice = lastRuleNotice
            if let notice = lastRuleNotice?.trimmingCharacters(in: .whitespacesAndNewlines),
               notice.hasPrefix("刚放行的") {
                showToast(notice)
            }

        case let .waveCheckpointResult(result):
            checkpointTimeoutTasks.removeValue(forKey: result.waveId)?.cancel()
            checkpointBusyWaveIds.remove(result.waveId)
            var checkpointCallback = checkpointCallbacksByRequestId.removeValue(forKey: result.requestId)
            if let mappedReqId = checkpointRequestIdByWaveId[result.waveId],
               mappedReqId == result.requestId {
                checkpointRequestIdByWaveId.removeValue(forKey: result.waveId)
            } else if checkpointCallback == nil,
                      let fallbackReqId = checkpointRequestIdByWaveId.removeValue(forKey: result.waveId) {
                checkpointCallback = checkpointCallbacksByRequestId.removeValue(forKey: fallbackReqId)
            }
            if result.ok {
                let summary = result.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                let fallback = result.action == "undo" ? "已撤销回滚" : "已回退本轮改动"
                showToast(summary.isEmpty ? fallback : summary)
            } else {
                let detail = (result.error ?? result.summary).trimmingCharacters(in: .whitespacesAndNewlines)
                let prefix = result.action == "undo" ? "撤销回滚失败" : "回退失败"
                if detail.isEmpty {
                    showToast(prefix)
                } else if detail.hasPrefix(prefix) {
                    showToast(detail)
                } else {
                    showToast("\(prefix)：\(detail)")
                }
            }
            checkpointCallback?(result.ok)
            refreshSnapshot()

        case let .headlessControlResult(result):
            let trackedKey = headlessControlBusyKeyByRequestId.removeValue(forKey: result.requestId)
            let trackedCwd = headlessControlCwdByRequestId.removeValue(forKey: result.requestId)
            let headlessCallback = headlessControlCallbacksByRequestId.removeValue(forKey: result.requestId)
            let attachmentMeta = headlessSteerAttachmentMetaByRequestId.removeValue(forKey: result.requestId)
            let trimmedCwd = result.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
            if let trackedKey {
                headlessControlTimeoutTasks.removeValue(forKey: trackedKey)?.cancel()
                steeringBusyKeys.remove(trackedKey)
                let cwdToRelease = trackedCwd ?? trimmedCwd
                releaseLegacyHeadlessBusyCwdIfIdle(cwdToRelease)
                if trackedKey == cwdToRelease {
                    let stillBusy = headlessControlCwdByRequestId.values.contains(trackedKey)
                    if !stillBusy {
                        headlessControlBusyCwds.remove(trackedKey)
                    }
                }
            } else if !trimmedCwd.isEmpty {
                let normalizedCwd = Self.normalizedCheckpointCwd(trimmedCwd)
                let matchingKeys = steeringBusyKeys.filter { key in
                    key == trimmedCwd
                        || key.hasPrefix("\(trimmedCwd)#")
                        || (!normalizedCwd.isEmpty && (key == normalizedCwd || key.hasPrefix("\(normalizedCwd)#")))
                }
                for key in matchingKeys {
                    headlessControlTimeoutTasks.removeValue(forKey: key)?.cancel()
                    steeringBusyKeys.remove(key)
                }
                headlessControlTimeoutTasks.removeValue(forKey: trimmedCwd)?.cancel()
                headlessControlBusyCwds.remove(trimmedCwd)
                if !normalizedCwd.isEmpty, normalizedCwd != trimmedCwd {
                    headlessControlTimeoutTasks.removeValue(forKey: normalizedCwd)?.cancel()
                    headlessControlBusyCwds.remove(normalizedCwd)
                }
            }
            if result.action == "steer_clear" || result.action == "force_settle" {
                let targetKey = trackedKey ?? (trimmedCwd.isEmpty ? nil : trimmedCwd)
                if result.ok {
                    if let targetKey {
                        userClearedSteeringUntilByKey[targetKey] = Date().addingTimeInterval(5)
                    }
                    if !trimmedCwd.isEmpty {
                        userClearedSteeringUntilByKey[trimmedCwd] = Date().addingTimeInterval(5)
                    }
                } else {
                    if let targetKey {
                        userClearedSteeringUntilByKey.removeValue(forKey: targetKey)
                    }
                    if !trimmedCwd.isEmpty {
                        userClearedSteeringUntilByKey.removeValue(forKey: trimmedCwd)
                    }
                }
            }
            if result.ok {
                let summary = result.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                if let attachmentMeta, attachmentMeta.attachmentCount > 0 {
                    let unitLabel = attachmentMeta.allImages ? "张图片" : "个附件"
                    let alreadyMentionsAttachment = summary.contains("图") || summary.contains("附件")
                    if attachmentMeta.isAttachmentOnly {
                        if summary.isEmpty || summary == "已排队实时纠偏" || summary == "操作已生效" {
                            showToast("已排队 \(attachmentMeta.attachmentCount) \(unitLabel)")
                        } else if alreadyMentionsAttachment {
                            showToast(summary)
                        } else {
                            showToast("\(summary)（\(attachmentMeta.attachmentCount) \(unitLabel)）")
                        }
                    } else if summary.isEmpty {
                        showToast("已排队（含 \(attachmentMeta.attachmentCount) \(unitLabel)）")
                    } else if alreadyMentionsAttachment {
                        showToast(summary)
                    } else {
                        showToast("\(summary)（含 \(attachmentMeta.attachmentCount) \(unitLabel)）")
                    }
                } else {
                    let fallbackToast = result.action == "force_settle" ? "已标为已结束" : "操作已生效"
                    showToast(summary.isEmpty ? fallbackToast : summary)
                }
            } else {
                let detail = (result.error ?? result.summary).trimmingCharacters(in: .whitespacesAndNewlines)
                showToast("操作失败：\(detail.isEmpty ? "未知错误" : detail)")
            }
            headlessCallback?(result.ok)
            refreshSnapshot()

        case let .notifyConfigSnapshot(requestId, config, presenceState, error):
            remoteNotifyConfig = config
            if let presenceState, !presenceState.isEmpty {
                currentPresenceState = presenceState
            }
            if activeNotifyRequestId == nil || requestId == nil || activeNotifyRequestId == requestId {
                let wasUpdate = activeNotifyRequestIsUpdate
                clearInFlightNotifyRequests()
                if let error, !error.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    notifyFeedbackMessage = error
                    notifyFeedbackIsError = true
                } else if wasUpdate {
                    notifyFeedbackMessage = "通知配置已保存"
                    notifyFeedbackIsError = false
                }
            } else if let error, !error.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                notifyFeedbackMessage = error
                notifyFeedbackIsError = true
            }
            pushClientFocusState()

        case let .notifyTestResult(requestId, ok, summary, results):
            if activeNotifyRequestId == nil || activeNotifyRequestId == requestId {
                clearInFlightNotifyRequests()
            }
            lastNotifyTestResults = results
            notifyFeedbackIsError = !ok
            let trimmed = summary.trimmingCharacters(in: .whitespacesAndNewlines)
            notifyFeedbackMessage = trimmed.isEmpty
                ? (ok ? "测试通知已发送" : "测试通知发送失败")
                : trimmed

        case let .localNotification(payload):
            if remoteNotifyConfig.macosLocalNotificationsEnabled {
                localNotificationManager.deliver(payload)
            }

        case let .interactionRemoteNotified(payload):
            if !payload.requestId.isEmpty {
                remoteNotifiedByRequestId[payload.requestId] = payload
            }

        case let .worktreeActionResult(requestId, result):
            if let trackedKey = worktreeBusyKeyByRequestId.removeValue(forKey: requestId) {
                worktreeTimeoutTasks.removeValue(forKey: trackedKey)?.cancel()
                worktreeBusyPaths.remove(trackedKey)
            }
            if let wp = result.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines), !wp.isEmpty {
                worktreeTimeoutTasks.removeValue(forKey: wp)?.cancel()
                worktreeBusyPaths.remove(wp)
            }
            if let mr = result.mainRepoRoot?.trimmingCharacters(in: .whitespacesAndNewlines), !mr.isEmpty {
                worktreeTimeoutTasks.removeValue(forKey: mr)?.cancel()
                worktreeBusyPaths.remove(mr)
            }

            let createContext = worktreeCreateContextByRequestId.removeValue(forKey: requestId)
            lastWorktreeActionResult = result

            switch result.action {
            case "create":
                if result.ok,
                   let worktreePath = result.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !worktreePath.isEmpty,
                   let branch = result.branch?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !branch.isEmpty {
                    lastCreatedWorktreePath = worktreePath
                    lastCreatedWorktreeBranch = branch
                    let resolvedSourceCwd = createContext?.sourceCwd
                        ?? result.mainRepoRoot?.trimmingCharacters(in: .whitespacesAndNewlines)
                        ?? selectedWorkspace?.cwd
                        ?? ""
                    let resolvedProject = createContext?.projectName
                        ?? selectedWorkspace?.projectName
                        ?? URL(fileURLWithPath: resolvedSourceCwd).lastPathComponent
                    let handoff = CrossAgentHandoffBuilder.buildWorktreeIsolationHandoff(
                        projectName: resolvedProject,
                        sourceCwd: resolvedSourceCwd,
                        worktreePath: worktreePath,
                        branch: branch,
                        goal: createContext?.goal,
                        conflictingFiles: createContext?.conflictingFiles ?? []
                    )
                    lastCreatedWorktreeHandoff = handoff
                    copyToPasteboardSafely(handoff, toast: "已创建隔离 Worktree 并复制交接包")
                } else {
                    let detail = (result.error ?? result.summary).trimmingCharacters(in: .whitespacesAndNewlines)
                    showToast("创建 Worktree 失败：\(detail.isEmpty ? "未知错误" : detail)")
                }

            case "merge_back":
                if result.ok {
                    showToast("已拍照并安全合回主分支")
                } else if let conflicts = result.conflictFiles?
                    .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
                    .filter({ !$0.isEmpty }),
                    !conflicts.isEmpty {
                    let names = conflicts.prefix(3).map { ($0 as NSString).lastPathComponent }.joined(separator: "、")
                    let suffix = conflicts.count > 3 ? " 等 \(conflicts.count) 个文件" : ""
                    showToast("合回存在冲突：\(names)\(suffix)")
                } else {
                    let detail = (result.error ?? result.summary).trimmingCharacters(in: .whitespacesAndNewlines)
                    showToast("合回主分支失败：\(detail.isEmpty ? "未知错误" : detail)")
                }

            case "remove":
                if result.ok {
                    if let removedPath = result.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !removedPath.isEmpty,
                       lastCreatedWorktreePath == removedPath {
                        lastCreatedWorktreePath = nil
                        lastCreatedWorktreeBranch = nil
                        lastCreatedWorktreeHandoff = nil
                    }
                    let summary = result.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                    showToast(summary.isEmpty ? "已清理 Worktree" : summary)
                } else {
                    let detail = (result.error ?? result.summary).trimmingCharacters(in: .whitespacesAndNewlines)
                    showToast("清理 Worktree 失败：\(detail.isEmpty ? "未知错误" : detail)")
                }

            case "inspect":
                if !result.ok {
                    let detail = (result.error ?? result.summary).trimmingCharacters(in: .whitespacesAndNewlines)
                    showToast("检查 Worktree 差异失败：\(detail.isEmpty ? "未知错误" : detail)")
                }

            default:
                let summary = result.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                if !summary.isEmpty {
                    showToast(summary)
                }
            }
            refreshSnapshot()

        case let .retrospectiveSnapshot(snapshot, lastActionMessage, lastActionOk, lastAdoptedAssetId, _):
            applyProjectRetrospectiveSnapshot(snapshot)
            if snapshot.runningProjectKey == nil {
                pendingRunRetrospectiveProjectKey = nil
            } else if snapshot.runningProjectKey == pendingRunRetrospectiveProjectKey {
                pendingRunRetrospectiveProjectKey = nil
            }
            isRefreshingRetrospectiveProjects = false
            reconcileInFlightRetrospectiveItems(with: snapshot, lastActionOk: lastActionOk)
            let trimmedAssetId = lastAdoptedAssetId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let adoptedSuccessfully = !trimmedAssetId.isEmpty && lastActionOk != false
            if adoptedSuccessfully {
                markDistilledAssetNewlyEnabled(trimmedAssetId)
            }
            if let rawMessage = lastActionMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rawMessage.isEmpty {
                showRetrospectiveNotice(
                    message: rawMessage,
                    isError: lastActionOk == false,
                    showJumpToActiveRules: adoptedSuccessfully
                )
            }

        case let .contextAblationSnapshot(_, ok, snapshot, error, _):
            contextAblationTimeoutTask?.cancel()
            contextAblationTimeoutTask = nil
            isContextAblationLoading = false
            if ok, let snapshot {
                contextAblationSnapshot = snapshot
                if lastContextAblationPrehydrateAt == nil {
                    lastContextAblationPrehydrateAt = Date()
                }
            } else {
                let msg = (error ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                contextAblationBannerMessage = msg.isEmpty ? "冗余清理扫描失败，请稍后重试" : msg
            }

        case let .contextAblationActionResult(_, ok, result, _):
            contextAblationActionTimeoutTask?.cancel()
            contextAblationActionTimeoutTask = nil
            contextAblationActionAssetId = nil
            if let updatedSnapshot = result.snapshot {
                contextAblationSnapshot = updatedSnapshot
            }
            if ok && result.ok {
                contextAblationBannerMessage = (result.action == "restore")
                    ? "已恢复至原目录"
                    : "已归档，可随时恢复"
            } else {
                let err = (result.error ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                contextAblationBannerMessage = err.isEmpty
                    ? (result.action == "restore" ? "还原失败" : "归档失败")
                    : err
            }

        case let .hygieneSessionAuditResult(_, ok, snapshot, _):
            hygieneSessionAuditTimeoutTask?.cancel()
            hygieneSessionAuditTimeoutTask = nil
            isHygieneSessionAuditLoading = false
            if ok {
                hygieneSessionAudit = snapshot
                if snapshot.sinceDays > 0 {
                    hygieneSessionAuditWindowDays = snapshot.sinceDays
                }
            }

        case let .flightTimelineResult(_, snapshot, _):
            cacheFlightTimeline(snapshot)

        case let .flightAnchorDiffResult(_, diff, _):
            cacheFlightAnchorDiff(diff)
            handleFlightAnchorDiffPreviewUpdate(diff)

        case let .flightRollbackResult(requestId, result, timeline, _):
            flightRollbackTimeoutTasks.removeValue(forKey: requestId)?.cancel()
            let trackedAnchorId = flightRollbackAnchorIdByRequestId.removeValue(forKey: requestId)
            let trackedMeta = flightRollbackRequestMetaById.removeValue(forKey: requestId)
            let trimmedCheckpointId = result.checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedCheckpointId.isEmpty {
                flightBusyAnchorIds.remove(trimmedCheckpointId)
            }
            if let trackedAnchorId, !trackedAnchorId.isEmpty {
                flightBusyAnchorIds.remove(trackedAnchorId)
            }
            if let timeline {
                cacheFlightTimeline(timeline)
            }
            let isPeerConflictBlocked = result.status == "blocked_by_peer_conflict"
                || result.code == "PEER_CONFLICT_BLOCKED"
                || result.error == "PEER_CONFLICT_BLOCKED"
            if isPeerConflictBlocked {
                let conflictPaths = result.peerConflictPaths ?? []
                let safePaths = result.safeRollbackPaths ?? []
                let bashUntrackedPaths = result.bashUntrackedPaths ?? []
                let resolvedRepoRoot = (trackedMeta?.cwd.isEmpty == false ? trackedMeta?.cwd : nil)
                    ?? timeline?.repoRoot
                    ?? timeline?.cwd
                    ?? selectedWorkspace?.cwd
                    ?? ""
                let resolvedAnchorId = !trimmedCheckpointId.isEmpty
                    ? trimmedCheckpointId
                    : (trackedAnchorId ?? trackedMeta?.checkpointId ?? "")
                let trimmedSummary = result.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                let conflictMessage = trimmedSummary.isEmpty
                    ? "检测到另一个活跃任务正在修改 \(conflictPaths.count) 个重叠文件"
                    : trimmedSummary
                pendingFlightPeerConflict = PendingFlightPeerConflict(
                    repoRoot: resolvedRepoRoot,
                    anchorId: resolvedAnchorId,
                    waveId: trackedMeta?.waveId ?? timeline?.waveId,
                    sessionId: timeline?.sessionId,
                    peerConflictPaths: conflictPaths,
                    safeRollbackPaths: safePaths,
                    bashUntrackedPaths: bashUntrackedPaths,
                    message: conflictMessage
                )
            } else if result.ok {
                pendingFlightPeerConflict = nil
                let summary = result.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                var message = summary.isEmpty ? "已回退到该检查点" : summary
                let bashUntrackedCount = result.bashUntrackedPaths?.count ?? 0
                if bashUntrackedCount > 0 && !message.contains("终端脚本改动文件") {
                    message += "（含 \(bashUntrackedCount) 个终端脚本改动文件）"
                }
                flightLastFeedbackMessage = message
                showToast(message)
                refreshSnapshot()
            } else {
                let detail = (result.error ?? result.summary).trimmingCharacters(in: .whitespacesAndNewlines)
                let message = detail.isEmpty ? "检查点回退失败，请稍后重试" : (detail.hasPrefix("回退失败") ? detail : "回退失败：\(detail)")
                flightLastFeedbackMessage = message
                showToast(message)
            }
            if let callback = flightRollbackCallbacksByRequestId.removeValue(forKey: requestId) {
                callback(result)
            }

        case let .immuneAuditSummaryResult(_, ok, summary, _):
            if ok {
                immuneAuditSummary = summary
                if lastImmuneAuditPrehydrateAt == nil {
                    lastImmuneAuditPrehydrateAt = Date()
                }
                if let activeModes = summary.activeModes {
                    immuneRuleModes = activeModes
                }
            }

        case let .hygieneSnoozeResult(requestId, ok, sessionId, mode, error):
            if ok {
                if let requestId {
                    pendingHygieneSnoozeRollbacks.removeValue(forKey: requestId)
                }
            } else {
                if let requestId,
                   let rollback = pendingHygieneSnoozeRollbacks.removeValue(forKey: requestId) {
                    if let previousRecord = rollback.previousRecord {
                        hygieneSnoozeRecords[rollback.sessionId] = previousRecord
                    } else {
                        hygieneSnoozeRecords.removeValue(forKey: rollback.sessionId)
                    }
                    if let previousUntilTurn = rollback.previousUntilTurn {
                        snoozedHygieneUntilTurn[rollback.sessionId] = previousUntilTurn
                    } else {
                        snoozedHygieneUntilTurn.removeValue(forKey: rollback.sessionId)
                    }
                    persistHygieneSnoozeRecords()
                } else {
                    let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty, hygieneSnoozeRecords[trimmed]?.mode == mode {
                        hygieneSnoozeRecords.removeValue(forKey: trimmed)
                        snoozedHygieneUntilTurn.removeValue(forKey: trimmed)
                        persistHygieneSnoozeRecords()
                    }
                }
                let detail = (error ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !detail.isEmpty {
                    showToast("静默设置同步失败：\(detail)")
                }
            }

        case let .contextPolicySnapshot(snapshot):
            applyContextPolicySnapshot(snapshot)

        case let .autoCompactAuditSnapshot(snapshot, _):
            applyAutoCompactAuditSnapshot(snapshot)

        case let .cacheKeepaliveAuditSnapshot(snapshot, _):
            applyCacheKeepaliveAuditSnapshot(snapshot)

        case let .otlpReceiverStatus(status, _):
            applyOtlpReceiverStatus(status)

        case let .commandSloConfigSnapshot(_, ok, config, error, _):
            if ok {
                applyCommandSloConfig(config)
            } else if let error = error?.trimmingCharacters(in: .whitespacesAndNewlines), !error.isEmpty {
                showToast("命令提醒配置同步失败：\(error)")
            }

        case let .localHooksUpdate(snapshot, _):
            applyLocalHooksUpdate(snapshot)

        case let .localHooksMutateResult(result, _):
            applyLocalHooksMutateResult(result)

        case let .ack(requestType, ok, detail, _):
            let trimmedDetail = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            switch requestType {
            case "asset_decision":
                if !ok {
                    for (assetId, action) in inFlightAssetActions where action == .promote {
                        removeNewlyEnabledDistilledAsset(assetId)
                    }
                    if !optimisticRemovedAssets.isEmpty {
                        var restored = assetCandidates
                        for entry in optimisticRemovedAssets.values.sorted(by: { $0.index < $1.index }) {
                            if !restored.contains(where: { $0.id == entry.candidate.id }) {
                                let insertIdx = min(entry.index, restored.count)
                                restored.insert(entry.candidate, at: insertIdx)
                            }
                        }
                        assetCandidates = restored
                        optimisticRemovedAssets.removeAll()
                    }
                    inFlightAssetIds.removeAll()
                    inFlightAssetActions.removeAll()
                    showToast(trimmedDetail.isEmpty ? "操作失败，请稍后重试" : trimmedDetail)
                }
            case "distill_scan_now":
                let includedAi = distillScanIncludedAi
                distillScanTimeoutTask?.cancel()
                distillScanTimeoutTask = nil
                isDistillScanning = false
                distillScanIncludedAi = false
                if includedAi {
                    hasMoreAiDistillPendingAfterLastRun = ((distillIdleBudgetStatus?.pendingSemanticCount ?? 0) > 0)
                }
                if !trimmedDetail.isEmpty {
                    showToast(trimmedDetail)
                }
            case "distill_disable_asset":
                inFlightDisableAssetIds.removeAll()
                let msg = trimmedDetail.isEmpty
                    ? (ok ? "已停用并退回「待审建议」，可随时重新启用" : "停用失败，请重试")
                    : trimmedDetail
                showToast(msg)
                showDistillObservabilityNotice(msg, ok: ok, showJumpToExperience: ok)
                refreshSnapshot()
                refreshManagedArtifacts()
            case "distill_evolve_skill":
                clearInFlightSkillEvolutionActions()
                if !ok {
                    hasPendingDowngradeEvolution = false
                }
                let msg = trimmedDetail.isEmpty
                    ? (ok ? "技能保护方式已更新" : "操作失败，请重试")
                    : trimmedDetail
                showToast(msg)
                showDistillObservabilityNotice(msg, ok: ok, showJumpToExperience: false)
                refreshSnapshot()
                refreshManagedArtifacts()
            case "distill_promote_asset_global":
                clearInFlightPromoteGlobalActions()
                let msg = trimmedDetail.isEmpty
                    ? (ok ? "已升级为全局规则，将在本机所有项目中生效" : "升级为全局规则失败，请重试")
                    : trimmedDetail
                showToast(msg)
                showDistillObservabilityNotice(msg, ok: ok, showJumpToExperience: false)
                refreshSnapshot()
                refreshManagedArtifacts()
            case "distill_demote_asset_project":
                clearInFlightDemoteProjectActions()
                let msg = trimmedDetail.isEmpty
                    ? (ok ? "已退回原项目单独生效，不再影响其他项目" : "退回原项目失败，请重试")
                    : trimmedDetail
                showToast(msg)
                showDistillObservabilityNotice(msg, ok: ok, showJumpToExperience: false)
                refreshSnapshot()
                refreshManagedArtifacts()
            case "legacy_audit_action":
                clearInFlightLegacyAuditActions()
                if !ok {
                    let message = trimmedDetail.isEmpty ? "存量规则处理失败，请稍后重试" : trimmedDetail
                    managedArtifactsFeedbackMessage = message
                    managedArtifactsFeedbackIsError = true
                    showToast(message)
                    refreshSnapshot()
                } else if !trimmedDetail.isEmpty {
                    managedArtifactsFeedbackMessage = trimmedDetail
                    managedArtifactsFeedbackIsError = false
                    showToast(trimmedDetail)
                }
            case "live_distill_action":
                if !ok {
                    let message = trimmedDetail.isEmpty ? "实时沉淀操作未完成，请稍后重试" : trimmedDetail
                    showToast(message)
                    refreshSnapshot()
                }
            case "retrospective_list":
                isRefreshingRetrospectiveProjects = false
                if !ok {
                    let message = trimmedDetail.isEmpty ? "刷新复盘项目列表失败，请稍后重试" : trimmedDetail
                    showRetrospectiveNotice(message: message, isError: true)
                }
            case "retrospective_run":
                pendingRunRetrospectiveProjectKey = nil
                if !ok {
                    let message = trimmedDetail.isEmpty ? "深度复盘失败，请稍后重试" : trimmedDetail
                    showRetrospectiveNotice(message: message, isError: true)
                }
            case "retrospective_decide_item":
                if !ok {
                    inFlightRetrospectiveItemIds.removeAll()
                    let message = trimmedDetail.isEmpty ? "处理复盘建议失败，请稍后重试" : trimmedDetail
                    showRetrospectiveNotice(message: message, isError: true)
                }
            case "interaction_response":
                if ok {
                    recentActionReceipt = nil
                } else {
                    let base = recentActionReceipt
                        ?? (completionPeek?.kind == .actionReceipt ? completionPeek : nil)
                    let target = base.map(Self.receiptTargetName(from:)) ?? "Agent"
                    let subtitle = trimmedDetail.isEmpty
                        ? "后台服务未确认，请切回原窗口核对"
                        : trimmedDetail
                    let failedReceipt = CompletionPeekState(
                        id: "receipt-failed:\(base?.actionRequestId ?? UUID().uuidString):\(UUID().uuidString)",
                        workspaceId: base?.workspaceId ?? "",
                        externalTaskId: base?.externalTaskId,
                        agentType: base?.agentType ?? "agent",
                        title: "未送达 · \(target)",
                        subtitle: subtitle,
                        completedCount: 1,
                        remainingBusyCount: base?.remainingBusyCount ?? currentRemainingBusyCount,
                        tone: .failed,
                        cwd: base?.cwd ?? "",
                        sessionId: base?.sessionId ?? "",
                        projectName: base?.projectName ?? target,
                        terminal: base?.terminal,
                        externalUrl: base?.externalUrl,
                        kind: .actionReceipt,
                        actionRequestId: base?.actionRequestId,
                        receiptBadgeText: "未送达",
                        receiptSymbolName: "exclamationmark.triangle.fill",
                        customLingerSeconds: 4.0
                    )
                    recentActionReceipt = failedReceipt
                    if !isExpanded {
                        presentCompletionPeek(failedReceipt)
                    } else {
                        showToast("未送达：\(failedReceipt.subtitle)")
                    }
                }
            case "context_policy_get":
                isContextPolicyLoading = false
                contextPolicyRefreshTimeoutTask?.cancel()
                contextPolicyRefreshTimeoutTask = nil
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "读取自动整理配置失败，请稍后重试" : trimmedDetail
                    showContextPolicyFeedback(msg, isError: true)
                    showToast(msg)
                }
            case "context_policy_update", "context_policy_reset_agent", "context_policy_adopt_external":
                clearInFlightContextPolicyActionRequests()
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "自动整理配置更新失败，请稍后重试" : trimmedDetail
                    showContextPolicyFeedback(msg, isError: true)
                    showToast(msg)
                } else if !trimmedDetail.isEmpty {
                    showContextPolicyFeedback(trimmedDetail, isError: false)
                    showToast(trimmedDetail)
                }
            case "auto_compact_audit_get":
                clearInFlightAutoCompactAuditRequests()
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "读取无头自动整理记录失败，请稍后重试" : trimmedDetail
                    showToast(msg)
                }
            case "auto_compact_audit_clear":
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "清空无头自动整理记录失败，请稍后重试" : trimmedDetail
                    showToast(msg)
                }
            case "cache_keepalive_audit_get":
                clearInFlightCacheKeepaliveAuditRequests()
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "读取缓存保活记录失败，请稍后重试" : trimmedDetail
                    showToast(msg)
                }
            case "cache_keepalive_audit_clear":
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "清空缓存保活记录失败，请稍后重试" : trimmedDetail
                    showToast(msg)
                }
            case "cache_keepalive_sidecar_install":
                clearInFlightCacheKeepaliveSidecarRequests()
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "操作 Antigravity 保活组件失败，请稍后重试" : trimmedDetail
                    cacheKeepaliveSidecarFeedback = msg
                    showToast(msg)
                } else if !trimmedDetail.isEmpty {
                    cacheKeepaliveSidecarFeedback = trimmedDetail
                }
            case "otlp_receiver_get", "otlp_receiver_config", "otlp_tool_control":
                isOtlpReceiverUpdating = false
                updatingOtlpToolId = nil
                otlpReceiverUpdateTimeoutTask?.cancel()
                otlpReceiverUpdateTimeoutTask = nil
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "OTLP 接收器配置更新失败，请稍后重试" : trimmedDetail
                    otlpReceiverError = msg
                    showToast(msg)
                }
            case "local_hooks_refresh":
                isLocalHooksLoading = false
                localHooksRefreshTimeoutTask?.cancel()
                localHooksRefreshTimeoutTask = nil
                if !ok {
                    let msg = trimmedDetail.isEmpty ? "扫描本机 Hook 配置失败，请稍后重试" : trimmedDetail
                    localHooksFeedbackMessage = msg
                    localHooksFeedbackIsError = true
                    showToast(msg)
                }
            case "local_hooks_mutate":
                if !ok {
                    clearInFlightLocalHookMutations()
                    let msg = trimmedDetail.isEmpty ? "Hook 操作失败，请稍后重试" : trimmedDetail
                    localHooksFeedbackMessage = msg
                    localHooksFeedbackIsError = true
                    showToast(msg)
                }
            default:
                break
            }
        case .pong:
            break
        }
    }

    public func applySnapshot(
        sessions incoming: [LiveSessionSnapshot],
        workspaces incomingWorkspaces: [WorkspaceSummary]? = nil,
        llmUsage usage: LlmUsageSummary? = nil,
        pendingInteractions incomingInteractions: [InteractionRequest]? = nil,
        notch incomingNotch: NotchPillState? = nil,
        agentSources incomingAgentSources: [AgentSourceStatus]? = nil,
        harnessWorkshop incomingHarnessWorkshop: HarnessWorkshopSnapshot? = nil,
        managedArtifacts incomingManagedArtifacts: ManagedArtifactsSnapshot? = nil,
        llmConfig incomingLlmConfig: LlmConfigSnapshot? = nil,
        approvalAudit incomingApprovalAudit: ApprovalAuditSnapshot? = nil,
        distilledObservability incomingDistilledObservability: DistilledObservabilitySnapshot? = nil,
        projectRetrospective incomingProjectRetrospective: ProjectRetrospectiveSnapshot? = nil,
        contextPolicy incomingContextPolicy: ContextPolicySnapshot? = nil,
        otlpReceiver incomingOtlpReceiver: OtlpReceiverStatus? = nil,
        commandSloConfig incomingCommandSloConfig: CommandSloConfigSnapshot? = nil
    ) {
        let sortedSessions = Self.sortedByRecency(incoming)
        if rawSessions != sortedSessions {
            rawSessions = sortedSessions
        }
        if let incomingWorkspaces, rawWorkspaces != incomingWorkspaces {
            rawWorkspaces = incomingWorkspaces
        }
        if let usage, llmUsage != usage { llmUsage = usage }
        if notchState != incomingNotch { notchState = incomingNotch }
        if let incomingAgentSources, !incomingAgentSources.isEmpty, agentSources != incomingAgentSources {
            agentSources = incomingAgentSources
        }
        if let incomingHarnessWorkshop, harnessWorkshop != incomingHarnessWorkshop {
            harnessWorkshop = incomingHarnessWorkshop
        }
        if let incomingManagedArtifacts {
            if managedArtifacts != incomingManagedArtifacts {
                managedArtifacts = incomingManagedArtifacts
            }
            isManagedArtifactsRefreshing = false
            managedArtifactsRefreshTimeoutTask?.cancel()
            managedArtifactsRefreshTimeoutTask = nil
        }
        if let incomingLlmConfig, llmConfig != incomingLlmConfig {
            llmConfig = incomingLlmConfig
        }
        if let incomingApprovalAudit, approvalAudit != incomingApprovalAudit {
            approvalAudit = incomingApprovalAudit
        }
        if let incomingDistilledObservability {
            if distilledObservability != incomingDistilledObservability {
                distilledObservability = incomingDistilledObservability
            }
            reconcileInFlightPromoteGlobalActions(with: incomingDistilledObservability)
            reconcileInFlightDemoteProjectActions(with: incomingDistilledObservability)
        }
        if let incomingProjectRetrospective {
            applyProjectRetrospectiveSnapshot(incomingProjectRetrospective)
        }
        if let incomingContextPolicy {
            applyContextPolicySnapshot(incomingContextPolicy)
        }
        if let incomingOtlpReceiver {
            applyOtlpReceiverStatus(incomingOtlpReceiver)
        }
        if let incomingCommandSloConfig {
            applyCommandSloConfig(incomingCommandSloConfig)
        }
        // v0.9：daemon 主动下发待处理队列时以它为准（重连 / 重放后的唯一真源）；
        // 旧版 daemon 不发该字段 → 保留本地队列，只做一次过期清扫。
        // 原生 AX 授权卡（"agy-ax:"）由客户端直连宿主 AX 维护，在快照刷新时予以保留避免闪烁。
        if let incomingInteractions {
            let existingNativeAx = pendingInteractions.filter {
                $0.requestId.hasPrefix(Self.nativeAxRequestPrefix) && !$0.isExpired()
            }
            let nextPending = incomingInteractions.filter { !$0.isExpired() } + existingNativeAx
            let nextIds = Set(nextPending.map(\.requestId))
            if pendingInteractions != nextPending {
                pendingInteractions = nextPending
            }
            seenInteractionIds = seenInteractionIds.intersection(nextIds.union(foregroundSuppressedNativeAxIds))
            remoteNotifiedByRequestId = remoteNotifiedByRequestId.filter { nextIds.contains($0.key) }
            if let focused = focusedInteractionRequestId, !nextIds.contains(focused) {
                focusedInteractionRequestId = nil
            }
            if let banner = transientAlertBanner,
               banner.isInteraction,
               let bannerRequestId = banner.requestId,
               !nextIds.contains(bannerRequestId) {
                dismissTransientAlertBanner()
            }
        } else {
            pruneExpiredInteractionsShallow()
        }
        reconcileDisplayedSnapshots()
        pruneLocallyDismissedCommandAlerts()
        evaluatePendingSteeringDeliveries()
        reconcileWorkspaceSelection()
        reconcileSelection()
        evaluateAlertBanners()
        if let incomingInteractions {
            handleNewPendingInteractions(incomingInteractions)
        }
        evaluateWaitingUserAutoExpand()
        autoCollapseIfInteractionsCleared()
        restoreWorkspaceAfterInteractionsIfNeeded()
        syncInteractionBanner()
        evaluateCompletionPeeks()
        syncAxApprovalBridgePolling()
        triggerImmediateAxScanIfWaitingUserNeeded()
    }

    /// Daemon 断连或停机时，清空所有非本地 AX 镜像（来自 Daemon IPC）的挂起交互，
    /// 同步回收焦点、横幅与清扫定时器，防止断连期间已过期的卡片假死挂在岛上。
    private func clearDaemonPendingInteractionsOnDisconnect() {
        let remainingNativeAx = pendingInteractions.filter {
            $0.requestId.hasPrefix(Self.nativeAxRequestPrefix) && !$0.isExpired()
        }
        let hadDaemonInteractions = remainingNativeAx.count != pendingInteractions.count
        if hadDaemonInteractions {
            pendingInteractions = remainingNativeAx
        }
        let remainingIds = Set(remainingNativeAx.map(\.requestId))
        seenInteractionIds = seenInteractionIds.intersection(remainingIds.union(foregroundSuppressedNativeAxIds))
        remoteNotifiedByRequestId = remoteNotifiedByRequestId.filter { remainingIds.contains($0.key) }
        if let focused = focusedInteractionRequestId, !remainingIds.contains(focused) {
            focusedInteractionRequestId = nil
        }
        if let banner = transientAlertBanner,
           banner.isInteraction,
           let bannerRequestId = banner.requestId,
           !remainingIds.contains(bannerRequestId) {
            dismissTransientAlertBanner()
        }
        guard hadDaemonInteractions else {
            if pendingInteractions.isEmpty {
                interactionSweepTask?.cancel()
                interactionSweepTask = nil
            }
            return
        }
        reconcileDisplayedSnapshots()
        autoCollapseIfInteractionsCleared()
        restoreWorkspaceAfterInteractionsIfNeeded()
        syncInteractionBanner()
    }

    private func hasActivePendingInteraction(forSessionId sessionId: String) -> Bool {
        guard !sessionId.isEmpty else { return false }
        return pendingInteractions.contains { request in
            !request.isExpired() && request.sessionId == sessionId
        }
    }

    /// 严格证据过滤：对 Antigravity 而言，仅以下可信证据之一成立时才保留 `waitingUser`：
    /// 1. 确定性 `ask_question` / `ask_user` 问答（`isDeterministicWaitingUser`）；
    /// 2. `pendingInteractions` 中存在对应活跃卡片（Vigil Hook、后台物理 AX 弹窗或经 dwell 验证的未挂载提权提醒）；
    /// 3. `mountedApprovalAntigravitySessionIds` 命中（前台 AGY 窗口正挂载真实物理 AX 弹窗，仅因前台免打扰隐藏了冗余弹卡）。
    /// 其余启发式 `waiting_user`（含已挂载无卡的自动放行会话，及未提权的普通后台工具）一律降噪回 `.executingTool`。
    private func shouldSuppressHeuristicWaitingUser(_ session: LiveSessionSnapshot) -> Bool {
        guard session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity",
              session.liveState == .waitingUser,
              !Self.isDeterministicWaitingUser(session),
              !hasActivePendingInteraction(forSessionId: session.sessionId),
              !mountedApprovalAntigravitySessionIds.contains(session.sessionId) else {
            return false
        }
        return true
    }

    private func reconcileDisplayedSnapshots() {
        let rawById = Dictionary(uniqueKeysWithValues: rawSessions.map { ($0.sessionId, $0) })

        let projectedSessions = rawSessions.map { session -> LiveSessionSnapshot in
            guard shouldSuppressHeuristicWaitingUser(session) else { return session }
            return session.with(liveState: .executingTool, waitingPrompt: nil)
        }
        if sessions != projectedSessions {
            sessions = projectedSessions
        }

        let projectedWorkspaces = rawWorkspaces.map { workspace -> WorkspaceSummary in
            var workspaceChanged = false
            var anyWaitingSuppressedInRunningWave = false
            var anyWaitingRemainingInRunningWave = false

            let nextWaves = workspace.waves.map { wave -> WorkWave in
                if let hygiene = wave.sessionHygiene {
                    if cleanedHygieneSessionIds.contains(hygiene.sessionId),
                       let incomingPaths = hygiene.trashablePaths,
                       !incomingPaths.isEmpty {
                        let previouslyCleaned = cleanedHygienePathsBySessionId[hygiene.sessionId] ?? []
                        if incomingPaths.contains(where: { !previouslyCleaned.contains($0) }) {
                            removeCleanedHygieneSession(hygiene.sessionId)
                        }
                    }
                    if let record = hygieneSnoozeRecords[hygiene.sessionId],
                       record.mode != "false_positive",
                       hygiene.compactionCount > record.compactionCountAtSuppression {
                        hygieneSnoozeRecords.removeValue(forKey: hygiene.sessionId)
                        snoozedHygieneUntilTurn.removeValue(forKey: hygiene.sessionId)
                        persistHygieneSnoozeRecords()
                    }
                }
                guard wave.isRunning else { return wave }
                var waveWorkersChanged = false
                let nextWorkers = wave.workers.map { worker -> WaveWorkerSummary in
                    guard worker.liveState == .waitingUser else { return worker }
                    let suppress: Bool
                    if let rawSession = rawById[worker.sessionId] {
                        suppress = shouldSuppressHeuristicWaitingUser(rawSession)
                    } else if worker.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity",
                              !hasActivePendingInteraction(forSessionId: worker.sessionId),
                              !mountedApprovalAntigravitySessionIds.contains(worker.sessionId) {
                        if mountedCleanAntigravitySessionIds.contains(worker.sessionId) {
                            suppress = true
                        } else if let primaryRaw = rawById[wave.primarySessionId],
                                  shouldSuppressHeuristicWaitingUser(primaryRaw) {
                            suppress = true
                        } else {
                            suppress = false
                        }
                    } else {
                        suppress = false
                    }
                    if suppress {
                        waveWorkersChanged = true
                        anyWaitingSuppressedInRunningWave = true
                        return worker.with(liveState: .executingTool)
                    } else {
                        anyWaitingRemainingInRunningWave = true
                        return worker
                    }
                }

                var nextWaveBanner = wave.activeAlertBanner
                if waveWorkersChanged,
                   !nextWorkers.contains(where: { $0.liveState == .waitingUser }),
                   let banner = wave.activeAlertBanner?.trimmingCharacters(in: .whitespacesAndNewlines),
                   banner.hasPrefix("等待你确认") {
                    nextWaveBanner = nil
                }

                if waveWorkersChanged || nextWaveBanner != wave.activeAlertBanner {
                    workspaceChanged = true
                    return wave.with(workers: nextWorkers, activeAlertBanner: nextWaveBanner)
                }
                return wave
            }

            var nextWsBanner = workspace.activeAlertBanner
            if anyWaitingSuppressedInRunningWave,
               !anyWaitingRemainingInRunningWave,
               let banner = workspace.activeAlertBanner?.trimmingCharacters(in: .whitespacesAndNewlines),
               banner.hasPrefix("等待你确认") {
                nextWsBanner = nil
            }

            guard workspaceChanged || nextWsBanner != workspace.activeAlertBanner else {
                return workspace
            }
            return WorkspaceSummary(
                id: workspace.id,
                projectName: workspace.projectName,
                cwd: workspace.cwd,
                agentTypes: workspace.agentTypes,
                primarySessionId: workspace.primarySessionId,
                isBusy: workspace.isBusy,
                activeWorkerCount: workspace.activeWorkerCount,
                totalSessionCount: workspace.totalSessionCount,
                health: workspace.health,
                lastActivityAt: workspace.lastActivityAt,
                headline: workspace.headline,
                waves: nextWaves,
                steeringGuidance: workspace.steeringGuidance,
                activeAlertBanner: nextWsBanner,
                fileConflicts: workspace.fileConflicts,
                activeConflictPrompt: workspace.activeConflictPrompt,
                gitSummary: workspace.gitSummary,
                externalTaskRequirement: workspace.externalTaskRequirement,
                worktreeMeta: workspace.worktreeMeta,
                siblingWorktreeOverlaps: workspace.siblingWorktreeOverlaps,
                ownership: workspace.ownership,
                ownerName: workspace.ownerName,
                stalePiBeacon: workspace.stalePiBeacon
            )
        }
        let stabilizedWorkspaces = stabilizeWorkspaceOrder(projectedWorkspaces)
        if workspaces != stabilizedWorkspaces {
            workspaces = stabilizedWorkspaces
        }
        if !dismissedStalePiBeaconWorkspaceIds.isEmpty {
            let stillStaleIds = Set(stabilizedWorkspaces.filter(\.hasStalePiBeacon).map(\.id))
            let pruned = dismissedStalePiBeaconWorkspaceIds.intersection(stillStaleIds)
            if pruned != dismissedStalePiBeaconWorkspaceIds {
                dismissedStalePiBeaconWorkspaceIds = pruned
            }
        }
    }

    /// 锁定顶部项目 Tab 槽位顺序：
    /// 1) 按 `workspaceStabilityKey` 去重，保留 Daemon 传入的第一条代表项；
    /// 2) 仅移除本轮已消失的 key，其余既有 Tab 相对顺序纹丝不动；
    /// 3) 新出现的 key 按 Daemon 传入顺序追加到槽位表末尾。
    private func stabilizeWorkspaceOrder(_ projectedWorkspaces: [WorkspaceSummary]) -> [WorkspaceSummary] {
        var deduplicatedByKey: [String: WorkspaceSummary] = [:]
        var incomingKeysInOrder: [String] = []
        for workspace in projectedWorkspaces {
            let key = Self.workspaceStabilityKey(for: workspace)
            if deduplicatedByKey[key] == nil {
                deduplicatedByKey[key] = workspace
                incomingKeysInOrder.append(key)
            }
        }

        stableWorkspaceOrderKeys.removeAll { deduplicatedByKey[$0] == nil }

        let existingKeys = Set(stableWorkspaceOrderKeys)
        for key in incomingKeysInOrder where !existingKeys.contains(key) {
            stableWorkspaceOrderKeys.append(key)
        }

        return stableWorkspaceOrderKeys.compactMap { deduplicatedByKey[$0] }
    }

    // MARK: - 主动告警冒泡横幅

    /// 每次快照 / 流式更新后重新挑一遍「值得把用户叫回来」的新告警。
    /// - 已经在卡片里看得到的（展开态）只记账不打扰；
    /// - 同一条告警（工作区 + 波次 + 文案指纹）只冒一次；
    /// - 同时出现多条时优先报「关键」的，同级取最新开始的波次。
    private func evaluateAlertBanners() {
        guard !workspaces.isEmpty else { return }

        // 1) 收集当前所有活跃告警（带指纹）。
        var active: [(wave: WorkWave, fingerprint: String, signal: AlertSignal, workspaceId: String, projectName: String)] = []
        for workspace in workspaces {
            guard isWorkspaceFocused(workspace) else { continue }
            for wave in workspace.waves {
                guard let signal = alertBannerSignal(for: wave, in: workspace) else { continue }
                active.append(
                    (
                        wave: wave,
                        fingerprint: "\(workspace.id)|\(wave.id)|\(signal.message)",
                        signal: signal,
                        workspaceId: workspace.id,
                        projectName: workspace.projectName
                    )
                )
            }
        }

        let activeFingerprints = Set(active.map(\.fingerprint))
        let seenBefore = seenAlertBannerIds
        // 告警消失后指纹跟着失效：同一个波次恢复后再次卡住 / 报错，还能重新冒一次泡。
        seenAlertBannerIds = activeFingerprints

        var presentedCriticalBanner = false
        if alertBannerEnabled {
            // 2) 只冒「没见过」的那一条；同时出现多条时优先报关键的，同级取最新开始的波次。
            var candidate: AlertBannerState?
            var candidateStartedAt = -Double.greatestFiniteMagnitude

            for item in active {
                guard !seenBefore.contains(item.fingerprint) else { continue }

                // 展开态卡片里本来就能看到，只记账不打扰。
                guard !isExpanded, transientAlertBanner == nil else { continue }

                let state = AlertBannerState(
                    id: item.fingerprint,
                    workspaceId: item.workspaceId,
                    projectName: item.projectName,
                    message: item.signal.message,
                    isCritical: item.signal.isCritical
                )
                let currentIsCritical = candidate?.isCritical ?? false
                let isBetter = candidate == nil
                    || (state.isCritical && !currentIsCritical)
                    || (state.isCritical == currentIsCritical && item.wave.startedAt > candidateStartedAt)
                if isBetter {
                    candidate = state
                    candidateStartedAt = item.wave.startedAt
                }
            }

            if let candidate {
                presentAlertBanner(candidate)
                presentedCriticalBanner = candidate.isCritical
            }
        }

        evaluateRedAlertSoundTransitions(presentedCriticalBanner: presentedCriticalBanner)
    }

    private func resetRedAlertSoundTracking() {
        hasSeededRedAlertWorkspaces = false
        previousRedAlertWorkspaceIds.removeAll()
    }

    private func resetPendingSteeringTracking() {
        previousPendingSteeringByWaveKey.removeAll()
        userClearedSteeringUntilByKey.removeAll()
    }

    private func evaluatePendingSteeringDeliveries() {
        let now = Date()
        userClearedSteeringUntilByKey = userClearedSteeringUntilByKey.filter { $0.value > now }

        var nextPendingByWaveKey: [String: PendingSteeringSnapshot] = [:]
        var deliveredToast: String?

        for workspace in workspaces {
            let trimmedCwd = workspace.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalizedCwd = Self.normalizedCheckpointCwd(trimmedCwd)

            for wave in workspace.waves {
                let waveKey = "\(workspace.id)|\(wave.id)"
                if let pending = wave.pendingHeadlessSteering {
                    nextPendingByWaveKey[waveKey] = PendingSteeringSnapshot(
                        isRunning: wave.isRunning,
                        summary: pending
                    )
                    continue
                }

                guard wave.isRunning,
                      let previous = previousPendingSteeringByWaveKey[waveKey],
                      previous.isRunning else {
                    continue
                }

                let candidateSessionId = (previous.summary.sessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? previous.summary.sessionId
                    : (wave.primarySessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : wave.primarySessionId)

                let candidateKeys = [
                    Self.steeringBusyKey(cwd: trimmedCwd, sessionId: candidateSessionId),
                    Self.steeringBusyKey(cwd: trimmedCwd, sessionId: nil),
                    Self.steeringBusyKey(cwd: normalizedCwd, sessionId: candidateSessionId),
                    Self.steeringBusyKey(cwd: normalizedCwd, sessionId: nil),
                ].filter { !$0.isEmpty }

                let wasClearedByUser = candidateKeys.contains { key in
                    (userClearedSteeringUntilByKey[key] ?? .distantPast) > now
                }
                if wasClearedByUser {
                    for key in candidateKeys {
                        userClearedSteeringUntilByKey.removeValue(forKey: key)
                    }
                    continue
                }

                if deliveredToast == nil {
                    deliveredToast = previous.summary.mode == .hardBrake
                        ? "急停指令已触发"
                        : "指令已送达"
                }
            }
        }

        previousPendingSteeringByWaveKey = nextPendingByWaveKey
        if let deliveredToast {
            showToast(deliveredToast)
        }
    }

    private func evaluateRedAlertSoundTransitions(presentedCriticalBanner: Bool) {
        let visibleWorkspaces = workspaces.filter { isWorkspaceFocused($0) }
        let currentRedIds = Set(visibleWorkspaces.filter(\.hasVisibleRedAlert).map(\.id))
        guard hasSeededRedAlertWorkspaces else {
            previousRedAlertWorkspaceIds = currentRedIds
            if !workspaces.isEmpty {
                hasSeededRedAlertWorkspaces = true
            }
            if presentedCriticalBanner {
                playSoundIfAllowed(.alert)
            }
            return
        }
        let newlyRedIds = currentRedIds.subtracting(previousRedAlertWorkspaceIds)
        previousRedAlertWorkspaceIds = currentRedIds
        if presentedCriticalBanner || !newlyRedIds.isEmpty {
            playSoundIfAllowed(.alert)
        }
    }

    /// 一条波次是否值得冒泡，以及冒什么文案。
    /// 优先用 daemon 下发的 `activeAlertBanner`（带报错首行这种人话），
    /// 没有时仅对运行中波次用实时生命体征（卡住 / 等待确认）兜底；
    /// 琥珀色护栏（`proactiveBanner == false`）与已结束波次（如 `unverified_mutation`）绝不弹窗打扰。
    private func alertBannerSignal(for wave: WorkWave, in workspace: WorkspaceSummary) -> AlertSignal? {
        if let guardrail = wave.activeGuardrail, !guardrail.proactiveBanner {
            return nil
        }

        let banner = wave.activeAlertBanner?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let banner, !banner.isEmpty {
            return AlertSignal(
                message: banner,
                isCritical: isCriticalAlert(for: wave)
            )
        }

        guard wave.isRunning else { return nil }

        guard let live = liveAlertSignal(for: wave, in: workspace) else { return nil }
        return AlertSignal(
            message: live.message,
            isCritical: live.isCritical || isCriticalAlert(for: wave)
        )
    }

    private struct AlertSignal {
        let message: String
        let isCritical: Bool
    }

    private enum LiveAlertSignal {
        case stalled
        case waitingUser

        var message: String {
            switch self {
            case .stalled: return "疑似卡住，长时间没有新动作"
            case .waitingUser: return "等待你确认操作"
            }
        }

        var isCritical: Bool { self == .stalled }
    }

    /// 波次 worker 的生命体征优先；单轮波次没有 worker，就回落到该项目下会话的实时状态。
    private func liveAlertSignal(for wave: WorkWave, in workspace: WorkspaceSummary) -> LiveAlertSignal? {
        if wave.workers.contains(where: \.isHardStalled) { return .stalled }
        let waveStates = wave.workers.map(\.liveState)
        if waveStates.contains(.waitingUser) { return .waitingUser }

        let relatedSessions = sessions.filter { session in
            if session.sessionId == wave.primarySessionId || session.sessionId == workspace.primarySessionId {
                return true
            }
            return !workspace.cwd.isEmpty && session.cwd == workspace.cwd
        }
        if relatedSessions.contains(where: { session in
            session.liveState == .stalled
                && session.stalledDiagnosis?.actionability != "wait_for_timeout"
                && session.stalledDiagnosis?.severity != .baselineSlowInfo
                && session.stalledDiagnosis?.severity != .suspectAmber
        }) {
            return .stalled
        }
        if relatedSessions.contains(where: { $0.liveState == .waitingUser }) { return .waitingUser }
        return nil
    }

    /// 查找当前波次/工作区下处于 `waiting_user` 的关联实时会话（WaveCard 与自动展开状态机共用）。
    func waitingUserSession(for wave: WorkWave, in workspace: WorkspaceSummary?) -> LiveSessionSnapshot? {
        let waitingWorkerIds = Set(wave.workers.filter { $0.liveState == .waitingUser }.map(\.sessionId))
        let allWorkerIds = Set(wave.workers.map(\.sessionId))

        if let match = sessions.first(where: {
            $0.liveState == .waitingUser && ($0.sessionId == wave.primarySessionId || waitingWorkerIds.contains($0.sessionId))
        }) {
            return match
        }
        if let match = sessions.first(where: {
            $0.liveState == .waitingUser && allWorkerIds.contains($0.sessionId)
        }) {
            return match
        }
        if let workspace {
            if let match = sessions.first(where: {
                $0.liveState == .waitingUser && $0.sessionId == workspace.primarySessionId
            }) {
                return match
            }
            if !workspace.cwd.isEmpty,
               let match = sessions.first(where: {
                   $0.liveState == .waitingUser && $0.cwd == workspace.cwd
               }) {
                return match
            }
        }
        return nil
    }

    private func waitingCallSignature(for wave: WorkWave, in workspace: WorkspaceSummary) -> String {
        if let session = waitingUserSession(for: wave, in: workspace) {
            if let callId = session.activeTool?.callId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !callId.isEmpty {
                return callId
            }
            if let toolName = session.activeTool?.toolName.trimmingCharacters(in: .whitespacesAndNewlines),
               !toolName.isEmpty {
                return toolName
            }
            if let prompt = session.waitingPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
               !prompt.isEmpty {
                return prompt
            }
        }
        return "waiting"
    }

    private struct WaitingUserAutoExpandItem {
        let id: String
        let workspaceId: String
        let startedAt: Double
    }

    /// 仅当宿主窗口存在 100% 确定性的用户交互提问/确认（`waiting_user` 且非启发式超时提示），
    /// 且该工作区未被 `pendingInteractions` 覆盖时，才自动弹出灵动岛提醒用户；全部恢复或结束后自动收起。
    private func evaluateWaitingUserAutoExpand() {
        var activeItems: [WaitingUserAutoExpandItem] = []

        for workspace in workspaces {
            let hasPendingInteraction = pendingInteractions.contains {
                !$0.isExpired() && Self.interaction($0, belongsTo: workspace)
            }
            if hasPendingInteraction { continue }

            for wave in workspace.waves where wave.isRunning {
                guard liveAlertSignal(for: wave, in: workspace) == .waitingUser else { continue }
                guard let waitingSession = waitingUserSession(for: wave, in: workspace),
                      Self.isDeterministicWaitingUser(waitingSession) else {
                    continue
                }
                if shouldDeferWaitingUserAutoExpand(for: waitingSession) {
                    continue
                }
                let signature = waitingCallSignature(for: wave, in: workspace)
                activeItems.append(
                    WaitingUserAutoExpandItem(
                        id: "\(workspace.id)|\(wave.id)|\(signature)",
                        workspaceId: workspace.id,
                        startedAt: wave.startedAt
                    )
                )
            }
        }

        let activeIds = Set(activeItems.map(\.id))
        let seenBefore = seenWaitingUserAutoExpandIds
        seenWaitingUserAutoExpandIds = activeIds

        let fresh = activeItems.filter { !seenBefore.contains($0.id) }
        if !fresh.isEmpty {
            let lead = fresh.max { lhs, rhs in
                if lhs.startedAt != rhs.startedAt {
                    return lhs.startedAt < rhs.startedAt
                }
                return lhs.id > rhs.id
            } ?? fresh[0]

            if autoExpandOnApproval {
                if drawerMode != .runtime {
                    drawerMode = .runtime
                }
                selectWorkspace(lead.workspaceId)
                if !isExpanded {
                    lastAutoExpandAt = Date()
                    autoExpandedForWaitingUser = true
                    setExpanded(true)
                }
            }
            return
        }

        if activeIds.isEmpty, autoExpandedForWaitingUser, pendingInteractions.isEmpty, !isPinned {
            autoExpandedForWaitingUser = false
            setExpanded(false)
        }
    }

    private static func isDeterministicWaitingUser(_ session: LiveSessionSnapshot) -> Bool {
        if session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != "antigravity" {
            return true
        }
        let tool = session.activeTool?.toolName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if tool.contains("ask_question") || tool.contains("ask_user") {
            return true
        }
        let prompt = session.waitingPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return prompt == "等待你回答问题"
    }

    /// 供前后台切屏事件与测试复用：判断 `waiting_user` 自动展开是否应退让给当前前台桌面端宿主。
    internal func reevaluateWaitingUserAutoExpandForTesting() {
        evaluateWaitingUserAutoExpand()
    }

    /// 当 Antigravity 正在前台且审批卡已被 AX 确认就在当前可见 DOM 眼前（前台退让抑制）时，
    /// 卡片内不再额外渲染「去原窗口确认」蓝条，避免“前台故意藏了可点卡却又冒出回原处蓝条”的割裂感。
    public func isWaveWaitingUserSuppressedByForeground(
        _ wave: WorkWave,
        in workspace: WorkspaceSummary?
    ) -> Bool {
        guard foregroundDeferralMode != .off else { return false }
        guard isAntigravityFrontmostNow() else { return false }

        let waitingSession = waitingUserSession(for: wave, in: workspace)
        let candidateIds: [String] = [
            waitingSession?.sessionId,
            waitingSession?.parentSessionId,
            wave.primarySessionId,
            workspace?.primarySessionId,
        ].compactMap { raw in
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                return nil
            }
            return trimmed
        }
        return candidateIds.contains { mountedApprovalAntigravitySessionIds.contains($0) }
    }

    internal func shouldDeferWaitingUserAutoExpand(for session: LiveSessionSnapshot) -> Bool {
        guard foregroundDeferralMode != .off else { return false }
        guard currentPresenceState == "active" else { return false }

        let (frontBundle, frontApp) = currentFrontmostIdentity()
        guard !frontBundle.isEmpty || !frontApp.isEmpty else { return false }

        let agent = session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        var sessionsById: [String: LiveSessionSnapshot] = [:]
        sessionsById.reserveCapacity(sessions.count)
        for item in sessions {
            let key = item.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !key.isEmpty, sessionsById[key] == nil {
                sessionsById[key] = item
            }
        }

        func ancestorSessionIds(for target: LiveSessionSnapshot, maxDepth: Int = 6) -> [String] {
            var result: [String] = []
            let selfId = target.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
            var visited: Set<String> = selfId.isEmpty ? [] : [selfId]
            var currentParentId = target.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            var depth = 0
            while !currentParentId.isEmpty, depth < maxDepth, !visited.contains(currentParentId) {
                visited.insert(currentParentId)
                result.append(currentParentId)
                depth += 1
                guard let parentSnapshot = sessionsById[currentParentId] else {
                    break
                }
                currentParentId = parentSnapshot.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            }
            return result
        }

        func hasRootAncestorInSessions(_ item: LiveSessionSnapshot, maxDepth: Int = 6) -> Bool {
            let selfId = item.sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
            var visited: Set<String> = selfId.isEmpty ? [] : [selfId]
            var currentParentId = item.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            var depth = 0
            while !currentParentId.isEmpty, depth < maxDepth, !visited.contains(currentParentId) {
                visited.insert(currentParentId)
                depth += 1
                guard let parentSnapshot = sessionsById[currentParentId] else {
                    return false
                }
                let nextParent = parentSnapshot.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if nextParent.isEmpty {
                    return true
                }
                currentParentId = nextParent
            }
            return false
        }

        func distinctActiveMainSessionCount(matching predicate: (LiveSessionSnapshot) -> Bool) -> Int {
            var ids: Set<String> = []
            for item in sessions where item.isActive && predicate(item) {
                let parent = item.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if parent.isEmpty || !hasRootAncestorInSessions(item) {
                    ids.insert(item.sessionId)
                }
            }
            let selfParent = session.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !session.sessionId.isEmpty, selfParent.isEmpty || !hasRootAncestorInSessions(session) {
                ids.insert(session.sessionId)
            }
            return ids.count
        }

        if agent == "antigravity" {
            let isFrontmost = frontBundle.contains("antigravity") || frontApp.contains("antigravity")
            guard isFrontmost else { return false }
            if !allMountedAntigravitySessionIds.isEmpty {
                if allMountedAntigravitySessionIds.contains(session.sessionId) {
                    return true
                }
                return ancestorSessionIds(for: session).contains {
                    allMountedAntigravitySessionIds.contains($0)
                }
            }
            return distinctActiveMainSessionCount {
                $0.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity"
            } <= 1
        }

        if agent == "workbuddy" {
            let isFrontmost = frontBundle.contains("workbuddy")
                || frontBundle.contains("codebuddy")
                || frontApp.contains("workbuddy")
                || frontApp.contains("codebuddy")
            guard isFrontmost else { return false }
            return distinctActiveMainSessionCount {
                $0.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "workbuddy"
            } <= 1
        }

        if agent == "codex" {
            let isFrontmost = frontBundle == "com.openai.codex" || frontApp == "codex"
            guard isFrontmost else { return false }
            return distinctActiveMainSessionCount {
                $0.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "codex"
            } <= 1
        }

        return false
    }

    private func isCriticalAlert(for wave: WorkWave) -> Bool {
        if wave.activeGuardrail?.isRed == true { return true }
        if wave.health == .alert { return true }
        if wave.evidenceLevel == .failingLoop { return true }
        if wave.workers.contains(where: { $0.isHardStalled || $0.liveState == .aborted }) { return true }
        return false
    }

    /// 冒泡 6 秒后自动收回（用户点开抽屉或点胶囊会提前结束）。
    private func presentAlertBanner(_ banner: AlertBannerState) {
        alertBannerGeneration += 1
        let generation = alertBannerGeneration
        transientAlertBanner = banner
        alertBannerTask?.cancel()
        let lingerSeconds = alertBannerDurationPreset.seconds
        alertBannerTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(lingerSeconds * 1_000_000_000))
            guard let self, !Task.isCancelled, self.alertBannerGeneration == generation else { return }
            self.transientAlertBanner = nil
            self.alertBannerTask = nil
        }
    }

    /// 立即收回冒泡胶囊（点击外部 / 展开抽屉 / 用户点了胶囊）。
    public func dismissTransientAlertBanner() {
        guard transientAlertBanner != nil || alertBannerTask != nil else { return }
        alertBannerGeneration += 1
        alertBannerTask?.cancel()
        alertBannerTask = nil
        transientAlertBanner = nil
    }

    /// 点击冒泡胶囊：直达对应项目并展开抽屉。
    /// - 交互冒泡（权限确认 / 等待选择）会额外把那张交互卡翻到最前，
    ///   免得用户点了戳子还要在卡片里自己找。
    public func focusTransientAlertBanner() {
        guard let banner = transientAlertBanner else { return }
        if banner.isInteraction { focusedInteractionRequestId = banner.requestId }
        dismissTransientAlertBanner()
        if !banner.workspaceId.isEmpty { selectWorkspace(banner.workspaceId) }
        setExpanded(true, autoFocusActiveWorkspace: false)
    }

    /// 工作区选择的合法性维护：用户显式选过就保留（除非该工作区消失），
    /// 否则自动落到「最忙 / 最新」的项目上，并把会话选择同步到该项目主会话。
    private func reconcileWorkspaceSelection() {
        let candidates = displayWorkspaces
        guard !candidates.isEmpty else {
            selectedWorkspaceId = nil
            return
        }

        if let current = selectedWorkspaceId,
           let workspace = candidates.first(where: { $0.id == current }) {
            // 用户手动挑过的会话（包括子会话）不被流式快照反复抢回去，
            // 只有当它已经不属于这个项目时才对齐回主会话。
            let keepSession = selectedSessionId.map { existing in
                sessions.contains { $0.sessionId == existing }
                    && workspaceContains(workspace, sessionId: existing)
            } ?? false
            if !keepSession {
                syncSelectedSession(with: workspace)
            }
            return
        }

        let fallback = candidates.max { lhs, rhs in
            if lhs.isBusy != rhs.isBusy { return !lhs.isBusy }
            if lhs.liveWorkerCount != rhs.liveWorkerCount {
                return lhs.liveWorkerCount < rhs.liveWorkerCount
            }
            if lhs.lastActivityAt != rhs.lastActivityAt {
                return lhs.lastActivityAt < rhs.lastActivityAt
            }
            return lhs.id > rhs.id
        }
        selectedWorkspaceId = fallback?.id
        if let fallback {
            syncSelectedSession(with: fallback)
        }
    }

    private func syncSelectedSession(with workspace: WorkspaceSummary) {
        let primary = workspace.primarySessionId
        guard !primary.isEmpty, sessions.contains(where: { $0.sessionId == primary }) else { return }
        selectedSessionId = primary
    }

    private func workspaceContains(_ workspace: WorkspaceSummary, sessionId: String) -> Bool {
        if workspace.primarySessionId == sessionId { return true }
        return workspace.waves.contains { wave in
            wave.primarySessionId == sessionId || wave.workers.contains { $0.sessionId == sessionId }
        }
    }

    /// Keeps selection valid: an explicit user choice survives until the session
    /// disappears, otherwise fall back to the most demanding alive session.
    private func reconcileSelection() {
        if let current = selectedSessionId,
           sessions.contains(where: { $0.sessionId == current }) {
            return
        }

        let candidates = topLevelSessions.isEmpty ? sessions : topLevelSessions
        let fallback = candidates.first { $0.projection.health == .alert }
            ?? candidates.first { $0.projection.health == .watch }
            ?? candidates.first
        selectedSessionId = fallback?.sessionId
    }

    private static func sortedByRecency(_ input: [LiveSessionSnapshot]) -> [LiveSessionSnapshot] {
        input.sorted { lhs, rhs in
            if lhs.lastActivityAt == rhs.lastActivityAt {
                return lhs.sessionId < rhs.sessionId
            }
            return lhs.lastActivityAt > rhs.lastActivityAt
        }
    }

    // MARK: - 并行任务完成轻量微展（Completion Peek）

    public func dismissCompletionPeek() {
        isCompletionPeekHovered = false
        guard completionPeek != nil || completionPeekTask != nil else { return }
        completionPeekGeneration += 1
        completionPeekTask?.cancel()
        completionPeekTask = nil
        completionPeek = nil
    }

    public func setCompletionPeekHovered(_ hovered: Bool) {
        guard hovered != isCompletionPeekHovered else { return }
        isCompletionPeekHovered = hovered
        if hovered {
            completionPeekGeneration += 1
            completionPeekTask?.cancel()
            completionPeekTask = nil
        } else if let current = completionPeek {
            completionPeekGeneration += 1
            let generation = completionPeekGeneration
            completionPeekTask?.cancel()
            let leaveDelayNs: UInt64 = current.isPersistentRollover ? 1_500_000_000 : 1_200_000_000
            completionPeekTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: leaveDelayNs)
                guard let self,
                      !Task.isCancelled,
                      self.completionPeekGeneration == generation,
                      !self.isCompletionPeekHovered else {
                    return
                }
                self.handleCompletionPeekNaturalTimeout()
            }
        }
    }

    public func activateCompletionPeek() {
        guard let peek = completionPeek else { return }
        let wsId = peek.workspaceId
        let taskId = peek.externalTaskId
        dismissCompletionPeek()
        if !wsId.isEmpty {
            selectWorkspace(wsId)
        }
        if let taskId, !taskId.isEmpty {
            pendingExternalTaskFocusId = taskId
        } else {
            pendingExternalTaskFocusId = nil
        }
        drawerMode = .runtime
        setExpanded(true, autoFocusActiveWorkspace: false)
    }

    public func jumpFromCompletionPeek() {
        guard let peek = completionPeek else { return }
        dismissCompletionPeek()
        if let directUrl = nonEmptyTrimmed(peek.externalUrl) {
            openExternalURL(directUrl)
            return
        }
        var candidateSessionIds: [String] = []
        let appendSessionId: (String?) -> Void = { raw in
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty,
                  !candidateSessionIds.contains(trimmed) else { return }
            candidateSessionIds.append(trimmed)
        }
        appendSessionId(peek.sessionId)
        var resolvedTerminal = peek.terminal
        if let workspace = workspaces.first(where: { $0.id == peek.workspaceId }) {
            let matchedWave: WorkWave? = {
                if let taskId = nonEmptyTrimmed(peek.externalTaskId) {
                    return workspace.waves.first(where: {
                        resolvedWaveExternalTaskId($0, in: workspace) == taskId
                            || waveIssueKey($0)?.caseInsensitiveCompare(taskId) == .orderedSame
                    })
                }
                return workspace.waves.first(where: { !$0.isRunning }) ?? workspace.waves.first
            }()
            if let fallbackUrl = resolvedExternalTaskURL(
                for: matchedWave,
                in: workspace,
                candidateCwds: [peek.cwd, workspace.cwd].filter { !$0.isEmpty },
                issueIdHint: peek.externalTaskId,
                terminal: peek.terminal
            ) {
                openExternalURL(fallbackUrl)
                return
            }
            appendSessionId(matchedWave?.orchestratorWorker?.sessionId)
            appendSessionId(matchedWave?.primarySessionId)
            for worker in matchedWave?.workers ?? [] {
                appendSessionId(worker.sessionId)
            }
            appendSessionId(workspace.primarySessionId)
            if resolvedTerminal == nil {
                let snapshotSessions = rawSessions
                resolvedTerminal = candidateSessionIds.lazy.compactMap { id in
                    snapshotSessions.first(where: { $0.sessionId == id })?.terminal
                }.first
            }
        }
        activateSessionPanel(
            sessionIds: candidateSessionIds,
            projectName: peek.projectName,
            cwd: peek.cwd,
            agentType: peek.agentType,
            terminal: resolvedTerminal,
            triggerSource: "completion_peek"
        )
    }

    public func copyCompletionPeekFollowUp() {
        guard let prompt = nonEmptyTrimmed(completionPeek?.followUpPrompt) else { return }
        copyToClipboard(prompt, toast: "追问指令已复制 ✓")
        dismissCompletionPeek()
    }

    /// 从完工微展提醒一键复制主动作（按 SSOT 决策执行 `/compact` 或净身交接摘要，并立即乐观收起 + 记冷却）。
    public func copyCompletionPeekRolloverHandoff(dismissImmediately: Bool = true) {
        guard let peek = completionPeek else { return }
        let hygiene = peek.rolloverHygiene
        let copy = hygiene.map { SessionHygieneRolloverCopy.resolve(for: $0) }
        let recommendedAction = peek.rolloverRecommendedAction ?? copy?.recommendedAction ?? .newSession

        if recommendedAction == .compact {
            copyToClipboard(
                "/compact",
                toast: copy?.copiedToast ?? "已复制 /compact ✓ 贴入当前对话即可压缩释放空间"
            )
        } else {
            let text = nonEmptyTrimmed(peek.rolloverHandoffText) ?? {
                guard let hygiene else { return nil }
                let ws = workspaces.first(where: { $0.id == peek.workspaceId })
                let wave = ws?.waves.first(where: { !$0.isRunning }) ?? ws?.waves.first
                guard let wave else { return nil }
                return CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
                    wave: wave,
                    workspace: ws,
                    hygiene: hygiene,
                    sessions: sessions
                )
            }()
            guard let text else { return }
            let toast = copy?.handoffCopiedToast ?? "交接摘要已复制 ✓ 请直接新建对话窗口粘贴继续"
            copyToClipboard(text, toast: toast)
        }

        if let hygiene {
            acknowledgeSessionHygieneAction(hygiene: hygiene)
        }
        if dismissImmediately {
            dismissCompletionPeek()
        } else {
            completionPeek = peek.withoutHygieneAttachment()
        }
    }

    /// 关闭微展底部附带的换窗建议条：发送 `mode: "session"` 静默本会话并保留正常交付回执。
    public func dismissCompletionPeekRolloverForSession() {
        guard let current = completionPeek else { return }
        if let hygiene = current.rolloverHygiene {
            snoozeSessionHygiene(
                sessionId: hygiene.sessionId,
                currentTurnCount: hygiene.turnCount,
                compactionCount: hygiene.compactionCount,
                mode: "session",
                contextFillRatio: hygiene.contextFillRatio,
                traceId: hygiene.traceId,
                severity: hygiene.decision?.severity
            )
        }
        completionPeek = current.withoutHygieneAttachment()
    }

    public func dismissCompletionPeekRolloverForCurrentTurn() {
        dismissCompletionPeekRolloverForSession()
    }

    private func handleCompletionPeekNaturalTimeout() {
        if let hygiene = completionPeek?.rolloverHygiene {
            snoozeSessionHygiene(
                sessionId: hygiene.sessionId,
                currentTurnCount: hygiene.turnCount,
                compactionCount: hygiene.compactionCount,
                mode: "cooldown",
                turns: 10,
                durationMs: 1_800_000,
                contextFillRatio: hygiene.contextFillRatio,
                traceId: hygiene.traceId,
                severity: hygiene.decision?.severity
            )
        }
        dismissCompletionPeek()
    }

    public func acknowledgeCompletedWave(waveId: String? = nil) {
        if let trimmedWaveId = waveId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !trimmedWaveId.isEmpty {
            acknowledgedWaveIds.insert(trimmedWaveId)
        }
        dismissCompletionPeek()
        if !isPinned && !hasMandatoryPendingInteraction {
            setExpanded(false)
        } else if isPinned {
            showToast("已标为已阅")
        }
    }

    private func resetCompletionPeekTracking() {
        hasSeededRunningUnits = false
        observedRunningUnits.removeAll()
        recentActionReceipt = nil
    }

    private struct CompletionCandidate {
        let signature: String
        let workspaceId: String
        let externalTaskId: String?
        let agentType: String
        let title: String
        let subtitle: String
        let tone: CompletionPeekTone
        let completedAt: Double
        let followUpPrompt: String?
        let hasCodeChanges: Bool
        let cwd: String
        let sessionId: String
        let projectName: String
        let terminal: TerminalRoutingHint?
        let externalUrl: String?
        let rolloverHygiene: SessionHygieneReport?
        let rolloverTitle: String?
        let rolloverMetrics: String?
        let rolloverHandoffText: String?
        let rolloverActionTitle: String?
        let rolloverRecommendedAction: HygieneRecommendedAction?
        let rolloverSeverity: HygieneDecisionSeverity?
        let isPersistentRollover: Bool
        let autoCompactReceipt: AutoCompactReceipt?
    }

    private var currentRemainingBusyCount: Int {
        let busyWorkspaceFloor = displayWorkspaces.reduce(0) { count, ws in
            (ws.isBusy || ws.waves.contains(where: \.isRunning)) ? count + 1 : count
        }
        return max(activeWorkerCount, busyWorkspaceFloor)
    }

    private func evaluateCompletionPeeks() {
        let currentUnits = collectRunningUnits(from: workspaces)

        guard hasSeededRunningUnits else {
            observedRunningUnits = currentUnits
            if !workspaces.isEmpty {
                hasSeededRunningUnits = true
            }
            return
        }

        let previousUnits = observedRunningUnits
        observedRunningUnits = currentUnits

        let workspaceById = Dictionary(uniqueKeysWithValues: workspaces.map { ($0.id, $0) })
        var newlyCompleted: [CompletionCandidate] = []

        let subagentSessionIds = Set(
            rawSessions.compactMap { session -> String? in
                nonEmptyTrimmed(session.parentSessionId) != nil ? session.sessionId : nil
            }
        )

        for (unitKey, prevUnit) in previousUnits where currentUnits[unitKey] == nil {
            guard let workspace = workspaceById[prevUnit.workspaceId] else { continue }
            guard isWorkspaceFocused(workspace) else { continue }
            let finishedWave: WorkWave?
            if let taskKey = prevUnit.externalTaskKey {
                finishedWave = workspace.waves.first(where: { !$0.isRunning && waveIssueKey($0) == taskKey })
            } else {
                finishedWave = workspace.waves.first(where: { !$0.isRunning })
            }
            guard let finishedWave, Self.isMeaningfulCompletedWave(finishedWave) else { continue }

            // 防抢跑 1：纯子代理波次或父会话尚未接管汇总子代理结果时，整体任务绝未完成。
            if isSubagentOnlyWave(finishedWave, subagentSessionIds: subagentSessionIds)
                || hasUnprocessedSubagentCompletion(in: workspace) {
                continue
            }

            // 防抢跑 2：若波次存在显式任务清单（planSteps）且未异常中止，仍有 pending / in_progress 步骤时不提前报完工。
            if Self.hasIncompletePlanChecklist(finishedWave) {
                continue
            }

            let signature = "\(unitKey)|\(finishedWave.id)"
            guard !seenCompletedSignatures.contains(signature) else { continue }
            seenCompletedSignatures.insert(signature)
            pruneSeenCompletedSignaturesIfNeeded()

            newlyCompleted.append(
                makeCompletionCandidate(
                    signature: signature,
                    unit: prevUnit,
                    workspace: workspace,
                    wave: finishedWave
                )
            )
        }

        let remainingBusy = currentRemainingBusyCount

        if !newlyCompleted.isEmpty {
            guard completionPeekEnabled, !isExpanded, pendingInteractions.isEmpty else { return }

            let ordered = newlyCompleted.sorted { lhs, rhs in
                if lhs.completedAt != rhs.completedAt {
                    return lhs.completedAt < rhs.completedAt
                }
                return lhs.signature < rhs.signature
            }
            guard let latest = ordered.last(where: \.isPersistentRollover) ?? ordered.last else { return }

            let previousCount = completionPeek?.completedCount ?? 0
            let totalCompleted = previousCount + ordered.count
            let resolvedSubtitle: String = {
                if totalCompleted > 1 {
                    return latest.tone == .success
                        ? "等 \(totalCompleted) 个任务已完成"
                        : "\(latest.subtitle)（共 \(totalCompleted) 个任务结束）"
                }
                return latest.subtitle
            }()

            let nextState = CompletionPeekState(
                id: totalCompleted > 1 ? "\(latest.signature)#\(totalCompleted)" : latest.signature,
                workspaceId: latest.workspaceId,
                externalTaskId: latest.externalTaskId,
                agentType: latest.agentType,
                title: latest.title,
                subtitle: resolvedSubtitle,
                completedCount: totalCompleted,
                remainingBusyCount: remainingBusy,
                tone: latest.tone,
                followUpPrompt: latest.followUpPrompt,
                hasCodeChanges: latest.hasCodeChanges,
                cwd: latest.cwd,
                sessionId: latest.sessionId,
                projectName: latest.projectName,
                terminal: latest.terminal,
                externalUrl: latest.externalUrl,
                rolloverHygiene: latest.rolloverHygiene,
                rolloverTitle: latest.rolloverTitle,
                rolloverMetrics: latest.rolloverMetrics,
                rolloverHandoffText: latest.rolloverHandoffText,
                rolloverActionTitle: latest.rolloverActionTitle,
                rolloverRecommendedAction: latest.rolloverRecommendedAction,
                rolloverSeverity: latest.rolloverSeverity,
                isPersistentRollover: latest.isPersistentRollover,
                autoCompactReceipt: latest.autoCompactReceipt
            )
            presentCompletionPeek(nextState)
            playSoundIfAllowed(.completion)
            return
        }

        if let currentPeek = completionPeek {
            if currentPeek.kind == .actionReceipt {
                if isExpanded || !pendingInteractions.isEmpty {
                    dismissCompletionPeek()
                }
                return
            }
            guard completionPeekEnabled, !isExpanded, pendingInteractions.isEmpty else {
                dismissCompletionPeek()
                return
            }
            // 若刚刚提示完工的工作区/子任务已被主控唤醒继续执行下一步，立即收回微展条，绝不悬挂旧完工提示。
            let peekResumed: Bool = {
                if let taskId = nonEmptyTrimmed(currentPeek.externalTaskId) {
                    return currentUnits.values.contains {
                        $0.workspaceId == currentPeek.workspaceId
                            && ($0.externalTaskId == taskId || $0.externalTaskKey == taskId)
                    }
                }
                return currentUnits["ws:\(currentPeek.workspaceId)"] != nil
            }()
            if peekResumed {
                dismissCompletionPeek()
                return
            }
            if currentPeek.remainingBusyCount != remainingBusy {
                completionPeek = CompletionPeekState(
                    id: currentPeek.id,
                    workspaceId: currentPeek.workspaceId,
                    externalTaskId: currentPeek.externalTaskId,
                    agentType: currentPeek.agentType,
                    title: currentPeek.title,
                    subtitle: currentPeek.subtitle,
                    completedCount: currentPeek.completedCount,
                    remainingBusyCount: remainingBusy,
                    tone: currentPeek.tone,
                    followUpPrompt: currentPeek.followUpPrompt,
                    hasCodeChanges: currentPeek.hasCodeChanges,
                    cwd: currentPeek.cwd,
                    sessionId: currentPeek.sessionId,
                    projectName: currentPeek.projectName,
                    terminal: currentPeek.terminal,
                    externalUrl: currentPeek.externalUrl,
                    rolloverHygiene: currentPeek.rolloverHygiene,
                    rolloverTitle: currentPeek.rolloverTitle,
                    rolloverMetrics: currentPeek.rolloverMetrics,
                    rolloverHandoffText: currentPeek.rolloverHandoffText,
                    rolloverActionTitle: currentPeek.rolloverActionTitle,
                    rolloverRecommendedAction: currentPeek.rolloverRecommendedAction,
                    rolloverSeverity: currentPeek.rolloverSeverity,
                    isPersistentRollover: currentPeek.isPersistentRollover,
                    autoCompactReceipt: currentPeek.autoCompactReceipt
                )
            }
        }
    }

    private func collectRunningUnits(from workspaces: [WorkspaceSummary]) -> [String: ObservedRunningUnit] {
        var units: [String: ObservedRunningUnit] = [:]
        for workspace in workspaces {
            if workspace.externalTaskRequirement != nil {
                for wave in workspace.waves where wave.isRunning {
                    let taskKey = waveIssueKey(wave)
                    let unitKey = taskKey.map { "ext:\(workspace.id):\($0)" } ?? "ws:\(workspace.id)"
                    if units[unitKey] == nil {
                        units[unitKey] = ObservedRunningUnit(
                            unitKey: unitKey,
                            workspaceId: workspace.id,
                            externalTaskKey: taskKey,
                            externalTaskId: resolvedWaveExternalTaskId(wave, in: workspace),
                            externalTaskTitle: resolvedWaveExternalTaskTitle(wave, in: workspace)
                        )
                    }
                }
            } else if workspace.isBusy
                || workspace.waves.contains(where: \.isRunning)
                || hasActiveSubagentHandoffWindow(in: workspace) {
                let unitKey = "ws:\(workspace.id)"
                units[unitKey] = ObservedRunningUnit(
                    unitKey: unitKey,
                    workspaceId: workspace.id,
                    externalTaskKey: nil,
                    externalTaskId: nil,
                    externalTaskTitle: nil
                )
            }
        }
        return units
    }

    /// 判断波次是否仅包含子代理会话（子代理单独收尾不代表主任务交付完成）。
    private func isSubagentOnlyWave(_ wave: WorkWave, subagentSessionIds: Set<String>) -> Bool {
        guard !wave.workers.isEmpty else { return false }
        return wave.workers.allSatisfy { subagentSessionIds.contains($0.sessionId) }
    }

    /// 因果序判定：当工作区内任意子代理的最后活跃时间晚于其父主控会话时，说明父会话尚未唤醒汇总交付。
    private func hasUnprocessedSubagentCompletion(in workspace: WorkspaceSummary) -> Bool {
        let waveSessionIds = Set(workspace.waves.flatMap { $0.workers.map(\.sessionId) })
        let normalizedWsCwd = workspace.cwd.trimmingCharacters(in: .whitespacesAndNewlines)

        for child in rawSessions {
            guard let parentId = nonEmptyTrimmed(child.parentSessionId) else { continue }
            let belongsToWorkspace = waveSessionIds.contains(child.sessionId)
                || waveSessionIds.contains(parentId)
                || workspace.primarySessionId == parentId
                || (!normalizedWsCwd.isEmpty && child.cwd.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedWsCwd)
            guard belongsToWorkspace else { continue }

            if child.liveState.isBusy {
                return true
            }
            if let parent = rawSessions.first(where: { $0.sessionId == parentId }) {
                if parent.liveState.isBusy {
                    return true
                }
                if child.lastActivityAt > parent.lastActivityAt && parent.liveState != .aborted {
                    return true
                }
            }
        }
        return false
    }

    /// 在子代理刚结束 → 父主控等待异步消息唤醒的短窗口（90s 内）维持运行单元，防止下一轮唤醒时丢失基线。
    private func hasActiveSubagentHandoffWindow(in workspace: WorkspaceSummary) -> Bool {
        guard hasUnprocessedSubagentCompletion(in: workspace) else { return false }
        let latestClockMs = max(
            workspace.lastActivityAt,
            rawSessions.map(\.lastActivityAt).max() ?? 0
        )
        let waveSessionIds = Set(workspace.waves.flatMap { $0.workers.map(\.sessionId) })
        let normalizedWsCwd = workspace.cwd.trimmingCharacters(in: .whitespacesAndNewlines)

        for child in rawSessions {
            guard let parentId = nonEmptyTrimmed(child.parentSessionId) else { continue }
            let belongsToWorkspace = waveSessionIds.contains(child.sessionId)
                || waveSessionIds.contains(parentId)
                || workspace.primarySessionId == parentId
                || (!normalizedWsCwd.isEmpty && child.cwd.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedWsCwd)
            guard belongsToWorkspace else { continue }
            if child.liveState.isBusy {
                return true
            }
            if let parent = rawSessions.first(where: { $0.sessionId == parentId }),
               child.lastActivityAt > parent.lastActivityAt,
               (latestClockMs - child.lastActivityAt) <= 90_000 {
                return true
            }
        }
        return false
    }

    /// 当波次声明了多步清单（planSteps）且未因报错/中断终止时，若仍有 pending / in_progress 步骤则视为阶段中途。
    private static func hasIncompletePlanChecklist(_ wave: WorkWave) -> Bool {
        guard let steps = wave.planSteps, !steps.isEmpty else { return false }
        let isTerminalFailureOrAbort = wave.deliveryReceipt?.isFailingExit == true
            || (wave.stopAttribution?.isLlmFault == true && wave.stopAttribution?.isRed == true)
            || wave.stopAttribution?.kind == "user_aborted"
        if isTerminalFailureOrAbort {
            return false
        }
        return steps.contains { step in
            !step.isDone && !step.isSkipped && !step.isFailed
        }
    }

    private func waveIssueKey(_ wave: WorkWave) -> String? {
        if let ident = nonEmptyTrimmed(wave.externalTask?.identifier) { return ident }
        if let issueId = nonEmptyTrimmed(wave.externalTask?.issueId) { return issueId }
        return nil
    }

    private func resolvedNode(for wave: WorkWave, in workspace: WorkspaceSummary) -> ExternalTaskNode? {
        guard let tree = workspace.externalTaskRequirement?.issueTree, !tree.isEmpty else { return nil }
        if let issueId = nonEmptyTrimmed(wave.externalTask?.issueId),
           let match = tree.first(where: { $0.id == issueId }) {
            return match
        }
        if let ident = nonEmptyTrimmed(wave.externalTask?.identifier),
           let match = tree.first(where: { $0.identifier.caseInsensitiveCompare(ident) == .orderedSame }) {
            return match
        }
        return nil
    }

    private func resolvedWaveExternalTaskId(_ wave: WorkWave, in workspace: WorkspaceSummary) -> String? {
        if let issueId = nonEmptyTrimmed(wave.externalTask?.issueId) {
            return issueId
        }
        if let node = resolvedNode(for: wave, in: workspace) {
            return node.id
        }
        return nonEmptyTrimmed(wave.externalTask?.identifier)
    }

    private func resolvedWaveExternalTaskTitle(_ wave: WorkWave, in workspace: WorkspaceSummary) -> String? {
        if let title = nonEmptyTrimmed(wave.externalTask?.title) {
            return title
        }
        return resolvedNode(for: wave, in: workspace).flatMap { nonEmptyTrimmed($0.title) }
    }

    private func nonEmptyTrimmed(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func isMeaningfulCompletedWave(_ wave: WorkWave) -> Bool {
        wave.actionCount > 0
            || !(wave.codeChanges ?? []).isEmpty
            || wave.deliveryReceipt != nil
            || wave.stopAttribution != nil
    }

    private func pruneSeenCompletedSignaturesIfNeeded() {
        guard seenCompletedSignatures.count > 200 else { return }
        let activeWaveIds = Set(workspaces.flatMap { $0.waves.map(\.id) })
        seenCompletedSignatures = seenCompletedSignatures.filter { signature in
            guard let waveId = signature.split(separator: "|", maxSplits: 1).last else { return false }
            return activeWaveIds.contains(String(waveId))
        }
        if seenCompletedSignatures.count > 200 {
            seenCompletedSignatures.removeAll(keepingCapacity: true)
        }
    }

    /// 计算微展条（CompletionPeek）的真实视觉色调：
    /// 绝不把卡住（stalled）、异常中断（aborted）、红灯健康态或红色运行时护栏误判为绿灯 `.success`。
    nonisolated public static func resolvedCompletionPeekTone(for wave: WorkWave) -> CompletionPeekTone {
        let hasStalledOrAbortedWorker = wave.workers.contains {
            $0.isHardStalled || $0.liveState == .aborted
        }
        let guardrailSeverity = wave.activeGuardrail?.severity
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()

        if wave.deliveryReceipt?.isFailingExit == true
            || wave.evidenceLevel == .failingLoop
            || (wave.stopAttribution?.isLlmFault == true && wave.stopAttribution?.isRed == true)
            || hasStalledOrAbortedWorker
            || (wave.activeGuardrail?.code == "stalled" && guardrailSeverity == "red")
            || wave.health == .alert
            || guardrailSeverity == "red" {
            return .failed
        }
        if wave.stopAttribution?.kind == "user_aborted"
            || wave.deliveryReceipt?.isUnverifiedMutation == true
            || wave.deliveryReceipt?.hasUncoveredStacks == true
            || wave.evidenceLevel == .unverifiedMutation
            || wave.stopAttribution?.isLlmFault == true
            || wave.health == .watch
            || guardrailSeverity == "amber"
            || wave.silentRisk?.hasHighRisk == true {
            return .warn
        }
        return .success
    }

    private func makeCompletionCandidate(
        signature: String,
        unit: ObservedRunningUnit,
        workspace: WorkspaceSummary,
        wave: WorkWave
    ) -> CompletionCandidate {
        let title: String = {
            if let ident = nonEmptyTrimmed(wave.externalTask?.identifier)
                ?? resolvedNode(for: wave, in: workspace).flatMap({ nonEmptyTrimmed($0.identifier) }),
               let rawIssueTitle = resolvedWaveExternalTaskTitle(wave, in: workspace)
                ?? nonEmptyTrimmed(unit.externalTaskTitle) {
                let singleLine = rawIssueTitle
                    .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let shortTitle = singleLine.count > 12 ? String(singleLine.prefix(12)) + "…" : singleLine
                if !shortTitle.isEmpty {
                    return "\(ident) · \(shortTitle)"
                }
            }
            return workspace.projectName
        }()

        let tone = Self.resolvedCompletionPeekTone(for: wave)

        let subtitle = CompletionPeekFormatter.formatSubtitle(wave: wave)
        let needsAttention = tone != .success
            || wave.deliveryReceipt?.isFailingExit == true
            || wave.deliveryReceipt?.isUnverifiedMutation == true
            || wave.deliveryReceipt?.hasUncoveredStacks == true
        let followUpPrompt = needsAttention
            ? (nonEmptyTrimmed(wave.deliveryReceipt?.followUpPrompt)
                ?? nonEmptyTrimmed(wave.steeringGuidance?.steeringPrompt))
            : nil

        let agentType = nonEmptyTrimmed(wave.orchestratorAgentType)
            ?? wave.agentTypes.compactMap(nonEmptyTrimmed).first
            ?? workspace.agentTypes.compactMap(nonEmptyTrimmed).first
            ?? "pi"

        let externalTaskId = resolvedWaveExternalTaskId(wave, in: workspace) ?? unit.externalTaskId
        let snapshotSessions = rawSessions
        let candidateSessionIds = [wave.primarySessionId] + wave.workers.map(\.sessionId) + [workspace.primarySessionId]
        let resolvedTerminal = candidateSessionIds.lazy
            .filter { !$0.isEmpty }
            .compactMap { id in snapshotSessions.first(where: { $0.sessionId == id })?.terminal }
            .first
            ?? snapshotSessions.first(where: { !workspace.cwd.isEmpty && $0.cwd == workspace.cwd && $0.terminal != nil })?.terminal
        let workerCwds = wave.workers.compactMap { worker in
            snapshotSessions.first(where: { $0.sessionId == worker.sessionId })?.cwd
                ?? sessions.first(where: { $0.sessionId == worker.sessionId })?.cwd
        }.filter { !$0.isEmpty }
        let candidateCwds = workerCwds.isEmpty
            ? [workspace.cwd].filter { !$0.isEmpty }
            : workerCwds
        let externalUrl = resolvedExternalTaskURL(
            for: wave,
            in: workspace,
            candidateCwds: candidateCwds,
            issueIdHint: externalTaskId,
            terminal: resolvedTerminal
        )

        let activeRolloverDecision: SessionHygieneDecision?
        let activeRolloverHygiene: SessionHygieneReport? = {
            guard hygieneOverloadPeekEnabled,
                  let hygiene = wave.sessionHygiene,
                  !hygieneCompletionPeekShownSessionIds.contains(hygiene.sessionId),
                  !isSessionHygieneSnoozed(for: hygiene) else {
                return nil
            }
            let decision = SessionHygieneRolloverCopy.resolvedDecision(
                for: hygiene,
                isRunning: false,
                isHeadlessOrchestrated: wave.isHeadlessOrchestrated,
                coldCacheAlertEnabled: coldCacheAlertEnabled
            )
            guard decision.surfaces.completionPeek else {
                return nil
            }
            return hygiene
        }()
        if let activeRolloverHygiene {
            activeRolloverDecision = SessionHygieneRolloverCopy.resolvedDecision(
                for: activeRolloverHygiene,
                isRunning: false,
                isHeadlessOrchestrated: wave.isHeadlessOrchestrated,
                coldCacheAlertEnabled: coldCacheAlertEnabled
            )
        } else {
            activeRolloverDecision = nil
        }
        let rolloverCopy = activeRolloverHygiene.map {
            SessionHygieneRolloverCopy.resolve(
                for: $0,
                isRunning: false,
                isHeadlessOrchestrated: wave.isHeadlessOrchestrated,
                coldCacheAlertEnabled: coldCacheAlertEnabled
            )
        }
        let rolloverHandoffText = activeRolloverHygiene.map { hygiene in
            CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
                wave: wave,
                workspace: workspace,
                hygiene: hygiene,
                sessions: snapshotSessions
            )
        }
        // 严禁将 .success 绿灯强行改成 .warn 黄灯：照常保留本轮真实交付色调。
        let resolvedTone = tone

        return CompletionCandidate(
            signature: signature,
            workspaceId: workspace.id,
            externalTaskId: externalTaskId,
            agentType: agentType,
            title: title,
            subtitle: subtitle,
            tone: resolvedTone,
            completedAt: wave.endedAt ?? wave.startedAt,
            followUpPrompt: followUpPrompt,
            hasCodeChanges: !(wave.codeChanges ?? []).isEmpty,
            cwd: workspace.cwd,
            sessionId: wave.primarySessionId,
            projectName: workspace.projectName,
            terminal: resolvedTerminal,
            externalUrl: externalUrl,
            rolloverHygiene: activeRolloverHygiene,
            rolloverTitle: rolloverCopy?.peekTitle,
            rolloverMetrics: rolloverCopy?.metricsLine,
            rolloverHandoffText: rolloverHandoffText,
            rolloverActionTitle: rolloverCopy?.primaryActionTitle,
            rolloverRecommendedAction: activeRolloverDecision?.recommendedAction,
            rolloverSeverity: activeRolloverDecision?.severity,
            isPersistentRollover: activeRolloverHygiene != nil,
            autoCompactReceipt: wave.autoCompactReceipt
        )
    }

    /// 换窗/减负提示微展条的温和驻留时长（秒）：足够显眼防漏看，但绝不永久挂在刘海下方挡窗口标签。
    public static let rolloverCompletionPeekLingerSeconds: TimeInterval = 8.0

    private func presentCompletionPeek(_ state: CompletionPeekState) {
        if isDoNotDisturbEnabled && state.kind != .actionReceipt {
            return
        }
        if state.isPersistentRollover, let sessionId = state.rolloverHygiene?.sessionId, !sessionId.isEmpty {
            hygieneCompletionPeekShownSessionIds.insert(sessionId)
            persistHygieneCompletionPeekShownSessionIds()
        }
        isCompletionPeekHovered = false
        completionPeekGeneration += 1
        let generation = completionPeekGeneration
        completionPeek = state
        completionPeekTask?.cancel()
        completionPeekTask = nil
        let lingerSeconds: TimeInterval
        if let custom = state.customLingerSeconds {
            lingerSeconds = custom
        } else if state.isPersistentRollover {
            lingerSeconds = max(completionPeekDurationPreset.seconds, Self.rolloverCompletionPeekLingerSeconds)
        } else {
            lingerSeconds = completionPeekDurationPreset.seconds
        }
        completionPeekTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(lingerSeconds * 1_000_000_000))
            guard let self,
                  !Task.isCancelled,
                  self.completionPeekGeneration == generation,
                  !self.isCompletionPeekHovered else {
                return
            }
            self.handleCompletionPeekNaturalTimeout()
        }
    }

    // MARK: - Toast & Distill Observability Notice

    public func showDistillObservabilityNotice(
        _ message: String,
        ok: Bool,
        showJumpToExperience: Bool = false
    ) {
        let notice = DistillObservabilityNotice(
            ok: ok,
            message: message,
            showJumpToExperience: showJumpToExperience
        )
        distillObservabilityNotice = notice
        distillObservabilityNoticeTask?.cancel()
        distillObservabilityNoticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 6_000_000_000)
            guard let self,
                  !Task.isCancelled,
                  self.distillObservabilityNotice?.id == notice.id else {
                return
            }
            self.distillObservabilityNotice = nil
        }
    }

    public func dismissDistillObservabilityNotice() {
        distillObservabilityNoticeTask?.cancel()
        distillObservabilityNoticeTask = nil
        distillObservabilityNotice = nil
    }

    // MARK: - Project Deep Retrospective

    public var selectedRetrospectiveProject: RetrospectiveProjectSummary? {
        guard let projects = projectRetrospective?.projects, !projects.isEmpty else {
            return nil
        }
        if let key = selectedRetrospectiveProjectKey,
           let matched = projects.first(where: { $0.projectKey == key }) {
            return matched
        }
        return projects.first
    }

    public var selectedRetrospectiveReport: ProjectRetrospectiveReport? {
        guard let key = selectedRetrospectiveProject?.projectKey else {
            return nil
        }
        return projectRetrospective?.reportsByProjectKey[key]
    }

    public func selectRetrospectiveProject(_ projectKey: String) {
        let trimmed = projectKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        selectedRetrospectiveProjectKey = trimmed
    }

    public func refreshProjectRetrospective() {
        isRefreshingRetrospectiveProjects = true
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "retrospective_list"]
        )
        client.send(.retrospectiveList)
    }

    public var activeRunningRetrospectiveProjectKey: String? {
        projectRetrospective?.runningProjectKey ?? pendingRunRetrospectiveProjectKey
    }

    public func runProjectRetrospective(projectKey: String, force: Bool = false) {
        let trimmed = projectKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard activeRunningRetrospectiveProjectKey == nil else { return }
        selectedRetrospectiveProjectKey = trimmed
        pendingRunRetrospectiveProjectKey = trimmed
        dismissRetrospectiveNotice()
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "retrospective_run",
                "projectKey": trimmed,
                "force": force ? "true" : "false",
            ]
        )
        client.send(.retrospectiveRun(projectKey: trimmed, force: force ? true : nil))
    }

    public func decideRetrospectiveItem(
        projectKey: String,
        itemId: String,
        action: RetrospectiveDecisionAction
    ) {
        let trimmedProject = projectKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedItem = itemId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedProject.isEmpty, !trimmedItem.isEmpty else { return }
        guard !inFlightRetrospectiveItemIds.contains(trimmedItem) else { return }
        inFlightRetrospectiveItemIds.insert(trimmedItem)
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "retrospective_decide_item",
                "projectKey": trimmedProject,
                "itemId": trimmedItem,
                "decision": action.rawValue,
            ]
        )
        client.send(.retrospectiveDecideItem(projectKey: trimmedProject, itemId: trimmedItem, action: action))
    }

    public func showRetrospectiveNotice(
        message: String,
        isError: Bool = false,
        showJumpToActiveRules: Bool = false
    ) {
        let notice = ProjectRetrospectiveNotice(
            message: message,
            isError: isError,
            showJumpToActiveRules: showJumpToActiveRules
        )
        retrospectiveNotice = notice
        retrospectiveNoticeTask?.cancel()
        if !isError {
            retrospectiveNoticeTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 6_000_000_000)
                guard let self,
                      !Task.isCancelled,
                      self.retrospectiveNotice?.id == notice.id else {
                    return
                }
                self.retrospectiveNotice = nil
            }
        } else {
            retrospectiveNoticeTask = nil
        }
    }

    public func dismissRetrospectiveNotice() {
        retrospectiveNoticeTask?.cancel()
        retrospectiveNoticeTask = nil
        retrospectiveNotice = nil
    }

    // MARK: - 免疫追溯依据查询与误报反馈

    public func fetchImmuneTraceDetail(traceId: String) {
        let trimmed = traceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard !loadingImmuneTraceIds.contains(trimmed) else { return }

        loadingImmuneTraceIds.insert(trimmed)
        immuneTraceTimeoutTasks.removeValue(forKey: trimmed)?.cancel()
        immuneTraceTimeoutTasks[trimmed] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.loadingImmuneTraceIds.remove(trimmed)
            self.immuneTraceTimeoutTasks.removeValue(forKey: trimmed)
        }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "immune_trace_get",
                "traceId": trimmed,
                "requestId": requestId,
            ]
        )
        client.send(.immuneTraceGet(requestId: requestId, traceId: trimmed))
    }

    public func waiveChecklist(
        sessionId: String,
        waveId: String? = nil,
        itemIds: [String]? = nil,
        waiveAll: Bool = false,
        note: String? = nil
    ) {
        let trimmedSession = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSession.isEmpty else { return }
        let cleanedItemIds = itemIds?
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard waiveAll || (cleanedItemIds?.isEmpty == false) else { return }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "checklist_waive",
                "sessionId": trimmedSession,
                "waiveAll": waiveAll ? "true" : "false",
                "requestId": requestId,
            ]
        )
        client.send(.checklistWaive(
            requestId: requestId,
            sessionId: trimmedSession,
            waveId: waveId,
            itemIds: cleanedItemIds,
            waiveAll: waiveAll,
            note: note
        ))
        showToast("已忽略未完计划提醒 ✓")
    }

    public func submitImmuneTraceFeedback(
        traceId: String,
        feedback: String,
        note: String? = nil,
        sessionId: String? = nil,
        showFeedbackToast: Bool = true
    ) {
        let trimmedId = traceId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedFeedback = feedback.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty, !trimmedFeedback.isEmpty else { return }

        let previousValue = immuneTraceFeedbackById[trimmedId]
            ?? immuneTraceDetails[trimmedId]?.userFeedback
            ?? "none"
        if previousImmuneFeedbackById[trimmedId] == nil {
            previousImmuneFeedbackById[trimmedId] = previousValue
        }
        setImmuneTraceFeedback(trimmedFeedback, forKey: trimmedId)

        let trimmedNote = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedNote = (trimmedNote?.isEmpty == false) ? trimmedNote : nil
        let requestId = UUID().uuidString
        immuneFeedbackRequestMetaByRequestId[requestId] = (traceId: trimmedId, previousValue: previousValue)
        scheduleImmuneFeedbackTimeout(requestId: requestId, traceId: trimmedId)
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "immune_trace_feedback",
                "traceId": trimmedId,
                "feedback": trimmedFeedback,
                "requestId": requestId,
            ]
        )
        client.send(.immuneTraceFeedback(
            requestId: requestId,
            traceId: trimmedId,
            feedback: trimmedFeedback,
            note: resolvedNote
        ))

        if trimmedFeedback == ImmuneUserFeedback.falsePositive.rawValue {
            let matchingWaveHygiene = workspaces
                .flatMap(\.waves)
                .compactMap(\.sessionHygiene)
                .first(where: { $0.traceId == trimmedId })
            let matchingAuditRow = hygieneSessionAudit?.sessions.first(where: {
                $0.events.contains(where: { $0.traceId == trimmedId })
            })
            let resolvedSessionId = nonEmptyTrimmed(sessionId)
                ?? nonEmptyTrimmed(immuneTraceDetails[trimmedId]?.sessionId)
                ?? nonEmptyTrimmed(matchingWaveHygiene?.sessionId)
                ?? nonEmptyTrimmed(matchingAuditRow?.sessionId)
            if let resolvedSessionId {
                let compactionCount = matchingWaveHygiene?.compactionCount ?? 0
                let contextFillRatio = matchingWaveHygiene?.contextFillRatio
                let turnCount = matchingWaveHygiene?.turnCount ?? 0
                snoozeSessionHygiene(
                    sessionId: resolvedSessionId,
                    currentTurnCount: turnCount,
                    compactionCount: compactionCount,
                    mode: "false_positive",
                    contextFillRatio: contextFillRatio,
                    traceId: trimmedId
                )
            }
        }

        if showFeedbackToast {
            switch trimmedFeedback {
            case "false_positive":
                showToast("已标记误报，本会话不再提醒 ✓")
            case "helpful":
                showToast("已记录有帮助反馈 ✓")
            case "snoozed":
                showToast("已暂缓此类提示 ✓")
            default:
                break
            }
        }
    }

    private func applyProjectRetrospectiveSnapshot(_ snapshot: ProjectRetrospectiveSnapshot) {
        if projectRetrospective != snapshot {
            projectRetrospective = snapshot
        }
        if snapshot.projects.isEmpty {
            selectedRetrospectiveProjectKey = nil
        } else if let current = selectedRetrospectiveProjectKey,
                  snapshot.projects.contains(where: { $0.projectKey == current }) {
            // 保留用户当前选中项目
        } else {
            selectedRetrospectiveProjectKey = snapshot.projects.first?.projectKey
        }
    }

    private func reconcileInFlightRetrospectiveItems(
        with snapshot: ProjectRetrospectiveSnapshot,
        lastActionOk: Bool?
    ) {
        if lastActionOk == false {
            inFlightRetrospectiveItemIds.removeAll()
            return
        }
        guard !inFlightRetrospectiveItemIds.isEmpty else { return }
        var statusByItemId: [String: RetrospectiveItemStatus] = [:]
        for report in snapshot.reportsByProjectKey.values {
            for item in report.items {
                statusByItemId[item.itemId] = item.status
            }
        }
        for itemId in inFlightRetrospectiveItemIds {
            if let status = statusByItemId[itemId] {
                if status != .pending {
                    inFlightRetrospectiveItemIds.remove(itemId)
                }
            } else {
                inFlightRetrospectiveItemIds.remove(itemId)
            }
        }
    }

    // MARK: - M6.5 全盘上下文消融体检与会话换窗审计

    public func refreshContextAblation(windowDays: Int = 30) {
        let clampedDays = max(1, min(windowDays, 365))
        isContextAblationLoading = true
        contextAblationBannerMessage = nil
        contextAblationTimeoutTask?.cancel()
        contextAblationTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.isContextAblationLoading {
                self.isContextAblationLoading = false
                self.contextAblationTimeoutTask = nil
                self.contextAblationBannerMessage = "冗余清理扫描超时，请稍后重试"
            }
        }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "context_ablation_scan",
                "windowDays": String(clampedDays),
                "requestId": requestId,
            ]
        )
        client.send(.contextAblationScan(requestId: requestId, windowDays: clampedDays))
    }

    public func archiveContextAsset(assetId: String) {
        let trimmed = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, contextAblationActionAssetId == nil else { return }

        contextAblationActionAssetId = trimmed
        contextAblationBannerMessage = nil
        contextAblationActionTimeoutTask?.cancel()
        contextAblationActionTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.contextAblationActionAssetId == trimmed {
                self.contextAblationActionAssetId = nil
                self.contextAblationActionTimeoutTask = nil
                self.contextAblationBannerMessage = "归档请求超时，请稍后重试"
            }
        }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "context_ablation_archive",
                "assetId": trimmed,
                "requestId": requestId,
            ]
        )
        client.send(.contextAblationArchive(requestId: requestId, assetId: trimmed))
    }

    public func restoreContextAsset(assetId: String) {
        let trimmed = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, contextAblationActionAssetId == nil else { return }

        contextAblationActionAssetId = trimmed
        contextAblationBannerMessage = nil
        contextAblationActionTimeoutTask?.cancel()
        contextAblationActionTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.contextAblationActionAssetId == trimmed {
                self.contextAblationActionAssetId = nil
                self.contextAblationActionTimeoutTask = nil
                self.contextAblationBannerMessage = "还原请求超时，请稍后重试"
            }
        }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "context_ablation_restore",
                "assetId": trimmed,
                "requestId": requestId,
            ]
        )
        client.send(.contextAblationRestore(requestId: requestId, assetId: trimmed))
    }

    public func refreshHygieneSessionAudit(sinceDays: Int? = nil) {
        if let sinceDays {
            hygieneSessionAuditWindowDays = max(1, min(sinceDays, 365))
        }
        let resolvedDays = hygieneSessionAuditWindowDays
        isHygieneSessionAuditLoading = true
        hygieneSessionAuditTimeoutTask?.cancel()
        hygieneSessionAuditTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.isHygieneSessionAuditLoading {
                self.isHygieneSessionAuditLoading = false
                self.hygieneSessionAuditTimeoutTask = nil
            }
        }

        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "hygiene_session_audit",
                "sinceDays": String(resolvedDays),
                "requestId": requestId,
            ]
        )
        client.send(.hygieneSessionAudit(requestId: requestId, sinceDays: resolvedDays))
    }

    public func dismissContextAblationBanner() {
        contextAblationBannerMessage = nil
    }

    // MARK: - 上下文容量与自动整理策略（Context Policy）

    public func refreshContextPolicy() {
        isContextPolicyLoading = true
        contextPolicyRefreshTimeoutTask?.cancel()
        contextPolicyRefreshTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.isContextPolicyLoading {
                self.isContextPolicyLoading = false
                self.contextPolicyRefreshTimeoutTask = nil
            }
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "context_policy_get"]
        )
        client.send(.contextPolicyGet)
    }

    public func updateHeadlessDefaultContextPreset(_ preset: ContextCompactPresetId) {
        let actionKey = "headless_default"
        guard !inFlightContextPolicyKeys.contains(actionKey) else { return }
        contextPolicyFeedbackMessage = nil
        contextPolicyFeedbackIsError = false
        inFlightContextPolicyKeys.insert(actionKey)
        scheduleContextPolicyActionTimeout(for: actionKey)
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "context_policy_update",
                "target": "headless_default",
                "preset": preset.rawValue,
            ]
        )
        client.send(.contextPolicyUpdate(
            target: "headless_default",
            sourceId: nil,
            preset: preset,
            forceTakeover: nil
        ))
    }

    public func updateAgentContextPreset(
        sourceId: String,
        preset: ContextCompactPresetId,
        forceTakeover: Bool? = nil
    ) {
        let trimmed = sourceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !inFlightContextPolicyKeys.contains(trimmed) else { return }
        contextPolicyFeedbackMessage = nil
        contextPolicyFeedbackIsError = false
        inFlightContextPolicyKeys.insert(trimmed)
        scheduleContextPolicyActionTimeout(for: trimmed)
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "context_policy_update",
                "target": "agent",
                "sourceId": trimmed,
                "preset": preset.rawValue,
                "forceTakeover": forceTakeover.map(String.init) ?? "nil",
            ]
        )
        client.send(.contextPolicyUpdate(
            target: "agent",
            sourceId: trimmed,
            preset: preset,
            forceTakeover: forceTakeover
        ))
    }

    public func resetAgentContextPolicy(sourceId: String) {
        let trimmed = sourceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !inFlightContextPolicyKeys.contains(trimmed) else { return }
        contextPolicyFeedbackMessage = nil
        contextPolicyFeedbackIsError = false
        inFlightContextPolicyKeys.insert(trimmed)
        scheduleContextPolicyActionTimeout(for: trimmed)
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "context_policy_reset_agent",
                "sourceId": trimmed,
            ]
        )
        client.send(.contextPolicyResetAgent(sourceId: trimmed))
    }

    public func adoptExternalAgentContextPolicy(sourceId: String) {
        let trimmed = sourceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !inFlightContextPolicyKeys.contains(trimmed) else { return }
        contextPolicyFeedbackMessage = nil
        contextPolicyFeedbackIsError = false
        inFlightContextPolicyKeys.insert(trimmed)
        scheduleContextPolicyActionTimeout(for: trimmed)
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "context_policy_adopt_external",
                "sourceId": trimmed,
            ]
        )
        client.send(.contextPolicyAdoptExternal(sourceId: trimmed))
    }

    public func dismissContextPolicyFeedback() {
        contextPolicyFeedbackTask?.cancel()
        contextPolicyFeedbackTask = nil
        contextPolicyFeedbackMessage = nil
        contextPolicyFeedbackIsError = false
    }

    private func applyContextPolicySnapshot(_ snapshot: ContextPolicySnapshot) {
        contextPolicy = snapshot
        isContextPolicyLoading = false
        contextPolicyRefreshTimeoutTask?.cancel()
        contextPolicyRefreshTimeoutTask = nil
        clearInFlightContextPolicyActionRequests()
    }

    private func showContextPolicyFeedback(_ message: String, isError: Bool) {
        contextPolicyFeedbackTask?.cancel()
        contextPolicyFeedbackMessage = message
        contextPolicyFeedbackIsError = isError
        contextPolicyFeedbackTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: isError ? 6_000_000_000 : 3_500_000_000)
            guard !Task.isCancelled, let self else { return }
            self.contextPolicyFeedbackMessage = nil
            self.contextPolicyFeedbackIsError = false
            self.contextPolicyFeedbackTask = nil
        }
    }

    private func scheduleContextPolicyActionTimeout(for key: String) {
        contextPolicyActionTimeoutTasks[key]?.cancel()
        contextPolicyActionTimeoutTasks[key] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 6_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.inFlightContextPolicyKeys.remove(key) != nil {
                self.contextPolicyActionTimeoutTasks.removeValue(forKey: key)
                self.showContextPolicyFeedback("自动整理配置同步超时，请稍后重试", isError: true)
            }
        }
    }

    private func clearInFlightContextPolicyActionRequests() {
        inFlightContextPolicyKeys.removeAll()
        for task in contextPolicyActionTimeoutTasks.values {
            task.cancel()
        }
        contextPolicyActionTimeoutTasks.removeAll()
    }

    private func clearInFlightContextPolicyRequests() {
        isContextPolicyLoading = false
        contextPolicyRefreshTimeoutTask?.cancel()
        contextPolicyRefreshTimeoutTask = nil
        clearInFlightContextPolicyActionRequests()
    }

    // MARK: - 无头自动整理审计（Auto Compact Audit）

    public func refreshAutoCompactAudit(windowDays: Int? = nil, limit: Int = 80) {
        let targetDays = windowDays ?? autoCompactAuditWindowDays
        autoCompactAuditWindowDays = targetDays
        isAutoCompactAuditLoading = true
        autoCompactAuditTimeoutTask?.cancel()
        autoCompactAuditTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.isAutoCompactAuditLoading {
                self.isAutoCompactAuditLoading = false
                self.autoCompactAuditTimeoutTask = nil
            }
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "auto_compact_audit_get",
                "windowDays": String(targetDays),
                "limit": String(limit),
            ]
        )
        client.send(.autoCompactAuditGet(windowDays: targetDays, limit: limit))
    }

    public func clearAutoCompactAudit() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "auto_compact_audit_clear"]
        )
        client.send(.autoCompactAuditClear)
    }

    public func applyAutoCompactAuditSnapshot(_ snapshot: AutoCompactAuditSnapshot) {
        autoCompactAudit = snapshot
        if snapshot.windowDays > 0 {
            autoCompactAuditWindowDays = snapshot.windowDays
        }
        isAutoCompactAuditLoading = false
        autoCompactAuditTimeoutTask?.cancel()
        autoCompactAuditTimeoutTask = nil
    }

    private func clearInFlightAutoCompactAuditRequests() {
        isAutoCompactAuditLoading = false
        autoCompactAuditTimeoutTask?.cancel()
        autoCompactAuditTimeoutTask = nil
    }

    // MARK: - 缓存保活审计（Cache Keepalive Audit）

    public func refreshCacheKeepaliveAudit(windowDays: Int? = nil, limit: Int = 100) {
        let targetDays = windowDays ?? cacheKeepaliveAuditWindowDays
        cacheKeepaliveAuditWindowDays = targetDays
        isCacheKeepaliveAuditLoading = true
        cacheKeepaliveAuditTimeoutTask?.cancel()
        cacheKeepaliveAuditTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.isCacheKeepaliveAuditLoading {
                self.isCacheKeepaliveAuditLoading = false
                self.cacheKeepaliveAuditTimeoutTask = nil
            }
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "cache_keepalive_audit_get",
                "windowDays": String(targetDays),
                "limit": String(limit),
            ]
        )
        client.send(.cacheKeepaliveAuditGet(windowDays: targetDays, limit: limit))
    }

    public func clearCacheKeepaliveAudit() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "cache_keepalive_audit_clear"]
        )
        client.send(.cacheKeepaliveAuditClear)
    }

    public func applyCacheKeepaliveAuditSnapshot(_ snapshot: CacheKeepaliveAuditSnapshot) {
        cacheKeepaliveAudit = snapshot
        if snapshot.windowDays > 0 {
            cacheKeepaliveAuditWindowDays = snapshot.windowDays
        }
        isCacheKeepaliveAuditLoading = false
        cacheKeepaliveAuditTimeoutTask?.cancel()
        cacheKeepaliveAuditTimeoutTask = nil
        clearInFlightCacheKeepaliveSidecarRequests()
    }

    public func installAgyKeepaliveSidecar(uninstall: Bool = false) {
        isCacheKeepaliveSidecarBusy = true
        cacheKeepaliveSidecarFeedback = nil
        cacheKeepaliveSidecarTimeoutTask?.cancel()
        cacheKeepaliveSidecarTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.isCacheKeepaliveSidecarBusy {
                self.isCacheKeepaliveSidecarBusy = false
                self.cacheKeepaliveSidecarTimeoutTask = nil
            }
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "cache_keepalive_sidecar_install",
                "uninstall": uninstall ? "true" : "false",
            ]
        )
        client.send(.cacheKeepaliveSidecarInstall(uninstall: uninstall))
    }

    private func clearInFlightCacheKeepaliveAuditRequests() {
        isCacheKeepaliveAuditLoading = false
        cacheKeepaliveAuditTimeoutTask?.cancel()
        cacheKeepaliveAuditTimeoutTask = nil
    }

    private func clearInFlightCacheKeepaliveSidecarRequests() {
        isCacheKeepaliveSidecarBusy = false
        cacheKeepaliveSidecarTimeoutTask?.cancel()
        cacheKeepaliveSidecarTimeoutTask = nil
    }

    // MARK: - 本地 Loopback OTLP/HTTP 接收器（M9.1）

    public static func encodeOtlpReceiverConfigPayload(
        enabled: Bool? = nil,
        port: Int? = nil
    ) throws -> Data {
        try JSONEncoder().encode(IpcClientMessage.otlpReceiverConfig(enabled: enabled, port: port))
    }

    public static func encodeOtlpToolControlPayload(
        toolId: String,
        action: String
    ) throws -> Data {
        try JSONEncoder().encode(IpcClientMessage.otlpToolControl(toolId: toolId, action: action))
    }

    public func refreshOtlpReceiverStatus() {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "otlp_receiver_get"]
        )
        client.send(.otlpReceiverGet)
    }

    public func setOtlpReceiverEnabled(_ enabled: Bool) {
        otlpReceiverError = nil
        isOtlpReceiverUpdating = true
        scheduleOtlpReceiverUpdateTimeout()
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "otlp_receiver_config",
                "enabled": enabled ? "true" : "false",
            ]
        )
        client.send(.otlpReceiverConfig(enabled: enabled, port: nil))
    }

    public func setOtlpReceiverPort(_ port: Int) {
        guard (1024...65535).contains(port) else {
            otlpReceiverError = "端口需在 1024 ~ 65535 之间"
            return
        }
        otlpReceiverError = nil
        isOtlpReceiverUpdating = true
        scheduleOtlpReceiverUpdateTimeout()
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "otlp_receiver_config",
                "port": String(port),
            ]
        )
        client.send(.otlpReceiverConfig(enabled: nil, port: port))
    }

    public func installOtlpTool(_ toolId: String) {
        otlpReceiverError = nil
        updatingOtlpToolId = toolId
        isOtlpReceiverUpdating = true
        scheduleOtlpReceiverUpdateTimeout()
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "otlp_tool_control",
                "toolId": toolId,
                "controlAction": "install",
            ]
        )
        client.send(.otlpToolControl(toolId: toolId, action: "install"))
    }

    public func uninstallOtlpTool(_ toolId: String) {
        otlpReceiverError = nil
        updatingOtlpToolId = toolId
        isOtlpReceiverUpdating = true
        scheduleOtlpReceiverUpdateTimeout()
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "otlp_tool_control",
                "toolId": toolId,
                "controlAction": "uninstall",
            ]
        )
        client.send(.otlpToolControl(toolId: toolId, action: "uninstall"))
    }

    private func applyOtlpReceiverStatus(_ status: OtlpReceiverStatus) {
        otlpReceiverStatus = status
        isOtlpReceiverUpdating = false
        updatingOtlpToolId = nil
        otlpReceiverUpdateTimeoutTask?.cancel()
        otlpReceiverUpdateTimeoutTask = nil
        otlpReceiverError = status.errorMessage
    }

    // MARK: - 命令卡死检测灵敏度与免打扰逃生阀

    public static func commandAlertDismissKey(sessionId: String?, commandKey: String) -> String {
        let normalizedSession = (sessionId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedCommand = commandKey.trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(normalizedSession)::\(normalizedCommand)"
    }

    public func isCommandAlertLocallyDismissed(sessionId: String?, commandKey: String) -> Bool {
        let key = Self.commandAlertDismissKey(sessionId: sessionId, commandKey: commandKey)
        return locallyDismissedCommandAlertKeys.contains(key)
    }

    private func applyCommandSloConfig(_ config: CommandSloConfigSnapshot) {
        commandSloSensitivity = config.sensitivity
        commandSloOverrides = config.overrides
    }

    private func pruneLocallyDismissedCommandAlerts() {
        guard !locallyDismissedCommandAlertKeys.isEmpty else { return }
        var activeKeys: Set<String> = []
        for workspace in rawWorkspaces {
            for wave in workspace.waves {
                guard let guardrail = wave.activeGuardrail, guardrail.code == "stalled" else { continue }
                let target = WaveCard.resolveCommandAlertTarget(
                    guardrail: guardrail,
                    wave: wave,
                    sessions: rawSessions
                )
                activeKeys.insert(Self.commandAlertDismissKey(sessionId: target.sessionId, commandKey: target.commandKey))
            }
        }
        locallyDismissedCommandAlertKeys.formIntersection(activeKeys)
    }

    public func suppressCommandSloAlert(
        sessionId: String?,
        commandKey: String,
        projectCwd: String?,
        mode: CommandSloSuppressMode
    ) {
        let trimmedCommandKey = commandKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCommandKey.isEmpty else { return }
        let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSessionId = (trimmedSessionId?.isEmpty == false) ? trimmedSessionId : nil
        let trimmedCwd = projectCwd?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedCwd = (trimmedCwd?.isEmpty == false) ? trimmedCwd : nil

        if mode != .clear {
            locallyDismissedCommandAlertKeys.insert(
                Self.commandAlertDismissKey(sessionId: resolvedSessionId, commandKey: trimmedCommandKey)
            )
            let toast: String
            switch mode {
            case .whitelistProject:
                toast = "已永久免打扰该命令 ✓"
            case .snooze24h, .once:
                toast = "已忽略，24 小时内不再提醒 ✓"
            case .clear:
                toast = "已恢复提醒 ✓"
            }
            showToast(toast)
        } else {
            locallyDismissedCommandAlertKeys.remove(
                Self.commandAlertDismissKey(sessionId: resolvedSessionId, commandKey: trimmedCommandKey)
            )
            showToast("已恢复提醒 ✓")
        }

        let durationMs: Double? = (mode == .snooze24h) ? 86_400_000 : nil
        client.send(.commandSloSuppress(
            requestId: UUID().uuidString,
            sessionId: resolvedSessionId,
            commandKey: trimmedCommandKey,
            projectCwd: resolvedCwd,
            mode: mode,
            durationMs: durationMs
        ))
    }

    public func setCommandStallSensitivity(_ sensitivity: CommandStallSensitivity) {
        commandSloSensitivity = sensitivity
        client.send(.commandSloSetSensitivity(
            requestId: UUID().uuidString,
            sensitivity: sensitivity
        ))
    }

    public func removeCommandSloOverride(key: String? = nil, clearAll: Bool = false) {
        if clearAll {
            commandSloOverrides.removeAll()
        } else if let key {
            commandSloOverrides.removeAll(where: { $0.key == key })
        }
        client.send(.commandSloRemoveOverride(
            requestId: UUID().uuidString,
            key: key,
            clearAll: clearAll ? true : nil
        ))
    }

    public func refreshCommandSloConfig() {
        client.send(.commandSloConfigGet(requestId: UUID().uuidString))
    }

    private func scheduleOtlpReceiverUpdateTimeout() {
        otlpReceiverUpdateTimeoutTask?.cancel()
        otlpReceiverUpdateTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 6_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.isOtlpReceiverUpdating {
                self.isOtlpReceiverUpdating = false
                self.updatingOtlpToolId = nil
                self.otlpReceiverUpdateTimeoutTask = nil
                self.otlpReceiverError = "OTLP 接收器配置同步超时，请稍后重试"
            }
        }
    }

    // MARK: - 全本机 Hook 盘点与冲突治理

    public func refreshLocalHooks() {
        guard isConnected else { return }
        isLocalHooksLoading = true
        localHooksRefreshTimeoutTask?.cancel()
        localHooksRefreshTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 6_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.isLocalHooksLoading {
                self.isLocalHooksLoading = false
                self.localHooksRefreshTimeoutTask = nil
            }
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "local_hooks_refresh"]
        )
        client.send(.localHooksRefresh)
    }

    public func mutateLocalHook(hookId: String, action: LocalHookMutationAction) {
        let trimmedId = hookId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty, !inFlightLocalHookIds.contains(trimmedId) else { return }
        inFlightLocalHookIds.insert(trimmedId)
        localHooksFeedbackMessage = nil
        localHooksFeedbackIsError = false
        localHooksMutateTimeoutTasks[trimmedId]?.cancel()
        localHooksMutateTimeoutTasks[trimmedId] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.inFlightLocalHookIds.remove(trimmedId) != nil {
                self.localHooksMutateTimeoutTasks.removeValue(forKey: trimmedId)
                self.localHooksFeedbackMessage = "Hook 操作响应超时，请稍后重试"
                self.localHooksFeedbackIsError = true
            }
        }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "local_hooks_mutate",
                "hookId": trimmedId,
                "mutationAction": action.rawValue,
            ]
        )
        client.send(.localHooksMutate(hookId: trimmedId, action: action))
    }

    public func dismissLocalHooksFeedback() {
        localHooksFeedbackMessage = nil
        localHooksFeedbackIsError = false
    }

    public func applyLocalHooksUpdateForTesting(_ snapshot: LocalHooksSnapshot) {
        applyLocalHooksUpdate(snapshot)
    }

    private func applyLocalHooksUpdate(_ snapshot: LocalHooksSnapshot) {
        localHooksSnapshot = snapshot
        isLocalHooksLoading = false
        localHooksRefreshTimeoutTask?.cancel()
        localHooksRefreshTimeoutTask = nil
    }

    private func applyLocalHooksMutateResult(_ result: LocalHookMutationResult) {
        inFlightLocalHookIds.remove(result.hookId)
        localHooksMutateTimeoutTasks.removeValue(forKey: result.hookId)?.cancel()
        localHooksSnapshot = result.snapshot
        isLocalHooksLoading = false
        localHooksRefreshTimeoutTask?.cancel()
        localHooksRefreshTimeoutTask = nil
        let trimmed = result.message.trimmingCharacters(in: .whitespacesAndNewlines)
        localHooksFeedbackMessage = trimmed.isEmpty ? nil : trimmed
        localHooksFeedbackIsError = !result.ok
    }

    private func clearInFlightLocalHookMutations() {
        inFlightLocalHookIds.removeAll()
        for task in localHooksMutateTimeoutTasks.values {
            task.cancel()
        }
        localHooksMutateTimeoutTasks.removeAll()
    }

    private func clearInFlightLocalHooksRequests() {
        isLocalHooksLoading = false
        localHooksRefreshTimeoutTask?.cancel()
        localHooksRefreshTimeoutTask = nil
        clearInFlightLocalHookMutations()
    }

    private func reconcileHygieneSessionAuditFeedback(traceId: String, feedback: ImmuneUserFeedback) {
        guard let current = hygieneSessionAudit else { return }
        var matched = false

        let updatedSessions: [SessionHygieneAuditRow] = current.sessions.map { row in
            var rowMatched = false
            let updatedEvents: [SessionHygieneAuditEvent] = row.events.map { event in
                guard event.traceId == traceId else { return event }
                rowMatched = true
                matched = true
                return SessionHygieneAuditEvent(
                    traceId: event.traceId,
                    timestamp: event.timestamp,
                    tier: event.tier,
                    primaryReason: event.primaryReason,
                    summary: event.summary,
                    contextFillRatio: event.contextFillRatio,
                    compactionCount: event.compactionCount,
                    recentMedianLatencyMs: event.recentMedianLatencyMs,
                    activeWindowImageCount: event.activeWindowImageCount,
                    userFeedback: feedback,
                    counterfactualStatus: event.counterfactualStatus,
                    extraWastedMs: event.extraWastedMs,
                    note: event.note
                )
            }
            guard rowMatched else { return row }

            let rowFpCount = updatedEvents.filter { $0.userFeedback == .falsePositive }.count
            let isRowFalsePositive = !updatedEvents.isEmpty
                && (updatedEvents.allSatisfy { $0.userFeedback == .falsePositive }
                    || updatedEvents.last?.userFeedback == .falsePositive)
            let nextOutcome: HygieneSessionOutcome = isRowFalsePositive ? .falsePositive : row.outcome
            let nextOutcomeSummary: String = isRowFalsePositive ? "已标为误报" : row.outcomeSummary
            return SessionHygieneAuditRow(
                sessionId: row.sessionId,
                projectKey: row.projectKey,
                agent: row.agent,
                firstAlertAt: row.firstAlertAt,
                lastAlertAt: row.lastAlertAt,
                totalAlerts: row.totalAlerts,
                compactSuggestedCount: row.compactSuggestedCount,
                rolloverSuggestedCount: row.rolloverSuggestedCount,
                urgentRolloverCount: row.urgentRolloverCount,
                latestTier: row.latestTier,
                outcome: nextOutcome,
                outcomeSummary: nextOutcomeSummary,
                peakContextFillRatio: row.peakContextFillRatio,
                peakLatencyMs: row.peakLatencyMs,
                falsePositiveCount: rowFpCount,
                events: updatedEvents
            )
        }

        guard matched else { return }

        var adoptedCount = 0
        var ignoredDegradedCount = 0
        var ignoredRecoveredCount = 0
        var falsePositiveSessionsCount = 0
        var totalFpEvents = 0
        var totalAlerts = 0

        for row in updatedSessions {
            totalAlerts += row.totalAlerts
            totalFpEvents += row.falsePositiveCount
            switch row.outcome {
            case .adoptedCompacted, .adoptedRolledOver:
                adoptedCount += 1
            case .ignoredDegraded:
                ignoredDegradedCount += 1
            case .ignoredRecovered:
                ignoredRecoveredCount += 1
            case .falsePositive:
                falsePositiveSessionsCount += 1
            default:
                break
            }
        }

        let decidedSessions = adoptedCount + ignoredDegradedCount + ignoredRecoveredCount
        let adoptionRate = decidedSessions > 0 ? Double(adoptedCount) / Double(decidedSessions) : nil
        let falsePositiveRate = totalAlerts > 0 ? Double(totalFpEvents) / Double(totalAlerts) : nil

        hygieneSessionAudit = SessionHygieneAuditSnapshot(
            generatedAt: current.generatedAt,
            sinceDays: current.sinceDays,
            totalSessions: updatedSessions.count,
            totalAlerts: totalAlerts,
            adoptedCount: adoptedCount,
            ignoredDegradedCount: ignoredDegradedCount,
            ignoredRecoveredCount: ignoredRecoveredCount,
            falsePositiveCount: falsePositiveSessionsCount,
            adoptionRate: adoptionRate,
            falsePositiveRate: falsePositiveRate,
            sessions: updatedSessions
        )
    }

    // MARK: - M7 多锚点飞行记录仪与免疫规则晋升

    public static func flightTimelineCacheKey(cwd: String, waveId: String?) -> String {
        let normalized = normalizedCheckpointCwd(cwd)
        let resolvedCwd = normalized.isEmpty
            ? cwd.trimmingCharacters(in: .whitespacesAndNewlines)
            : normalized
        let trimmedWave = waveId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return "\(resolvedCwd)::\(trimmedWave)"
    }

    public func fetchFlightTimeline(
        cwd: String,
        waveId: String? = nil,
        sessionId: String? = nil,
        limit: Int? = nil
    ) {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else { return }
        let trimmedWaveId = waveId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedWaveId = (trimmedWaveId?.isEmpty == false) ? trimmedWaveId : nil
        let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSessionId = (trimmedSessionId?.isEmpty == false) ? trimmedSessionId : nil
        let requestId = UUID().uuidString

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "flight_timeline_list",
                "cwd": trimmedCwd,
                "waveId": resolvedWaveId ?? "",
                "requestId": requestId,
            ]
        )
        client.send(
            .flightTimelineList(
                requestId: requestId,
                cwd: trimmedCwd,
                waveId: resolvedWaveId,
                sessionId: resolvedSessionId,
                limit: limit
            )
        )
    }

    public func openFlightAnchorDiffPreview(
        cwd: String,
        projectName: String,
        anchor: FlightAnchorEntry
    ) {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCheckpointId = anchor.checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty, !trimmedCheckpointId.isEmpty else { return }

        let anchorTitle = WaveFlightRecorderPresentation.anchorDisplayTitle(anchor)
        activeFlightDiffPreviewTarget = (cwd: trimmedCwd, projectName: projectName, anchor: anchor)

        let cachedDiff = flightAnchorDiffsById[trimmedCheckpointId]
        let cachedError = (cachedDiff?.ok == false) ? cachedDiff?.error : nil

        ApprovalDiffReviewWindowController.shared.showFlightAnchorDiff(
            projectName: projectName,
            cwd: trimmedCwd,
            checkpointId: trimmedCheckpointId,
            anchorTitle: anchorTitle,
            capturedAt: anchor.capturedAt,
            diff: cachedDiff,
            isLoading: cachedDiff == nil,
            errorMessage: cachedError,
            store: self,
            onRefresh: { [weak self] in
                guard let self else { return }
                self.refreshFlightAnchorDiffPreview(
                    cwd: trimmedCwd,
                    projectName: projectName,
                    anchor: anchor
                )
            }
        )

        if cachedDiff == nil {
            scheduleFlightDiffPreviewTimeout(
                checkpointId: trimmedCheckpointId,
                projectName: projectName,
                cwd: trimmedCwd,
                anchor: anchor
            )
        }
        fetchFlightAnchorDiff(cwd: trimmedCwd, checkpointId: trimmedCheckpointId)
    }

    private func refreshFlightAnchorDiffPreview(
        cwd: String,
        projectName: String,
        anchor: FlightAnchorEntry
    ) {
        let trimmedCheckpointId = anchor.checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCheckpointId.isEmpty else { return }
        activeFlightDiffPreviewTarget = (cwd: cwd, projectName: projectName, anchor: anchor)

        let anchorTitle = WaveFlightRecorderPresentation.anchorDisplayTitle(anchor)
        ApprovalDiffReviewWindowController.shared.showFlightAnchorDiff(
            projectName: projectName,
            cwd: cwd,
            checkpointId: trimmedCheckpointId,
            anchorTitle: anchorTitle,
            capturedAt: anchor.capturedAt,
            diff: nil,
            isLoading: true,
            errorMessage: nil,
            store: self,
            onRefresh: { [weak self] in
                guard let self else { return }
                self.refreshFlightAnchorDiffPreview(
                    cwd: cwd,
                    projectName: projectName,
                    anchor: anchor
                )
            }
        )
        scheduleFlightDiffPreviewTimeout(
            checkpointId: trimmedCheckpointId,
            projectName: projectName,
            cwd: cwd,
            anchor: anchor
        )
        fetchFlightAnchorDiff(cwd: cwd, checkpointId: trimmedCheckpointId)
    }

    private func scheduleFlightDiffPreviewTimeout(
        checkpointId: String,
        projectName: String,
        cwd: String,
        anchor: FlightAnchorEntry
    ) {
        flightDiffPreviewTimeoutTask?.cancel()
        flightDiffPreviewTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard !Task.isCancelled, let self else { return }
            guard ApprovalDiffReviewWindowController.shared.isShowingFlightAnchorDiff(checkpointId: checkpointId),
                  ApprovalDiffReviewWindowController.shared.session.isLoading else {
                return
            }
            let anchorTitle = WaveFlightRecorderPresentation.anchorDisplayTitle(anchor)
            ApprovalDiffReviewWindowController.shared.showFlightAnchorDiff(
                projectName: projectName,
                cwd: cwd,
                checkpointId: checkpointId,
                anchorTitle: anchorTitle,
                capturedAt: anchor.capturedAt,
                diff: nil,
                isLoading: false,
                errorMessage: "读取锚点差异超时，请点击右上角「刷新」重试",
                store: self,
                onRefresh: { [weak self] in
                    guard let self else { return }
                    self.refreshFlightAnchorDiffPreview(
                        cwd: cwd,
                        projectName: projectName,
                        anchor: anchor
                    )
                }
            )
        }
    }

    private func handleFlightAnchorDiffPreviewUpdate(_ diff: FlightAnchorDiffResult) {
        let trimmedId = diff.checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty else { return }
        guard ApprovalDiffReviewWindowController.shared.isShowingFlightAnchorDiff(checkpointId: trimmedId) else {
            return
        }
        flightDiffPreviewTimeoutTask?.cancel()
        flightDiffPreviewTimeoutTask = nil

        let target = activeFlightDiffPreviewTarget
        let projectName = target?.projectName ?? ""
        let cwd = target?.cwd ?? ""
        let anchorTitle = target.map { WaveFlightRecorderPresentation.anchorDisplayTitle($0.anchor) } ?? "指定锚点"
        let capturedAt = target?.anchor.capturedAt ?? 0

        ApprovalDiffReviewWindowController.shared.showFlightAnchorDiff(
            projectName: projectName,
            cwd: cwd,
            checkpointId: trimmedId,
            anchorTitle: anchorTitle,
            capturedAt: capturedAt,
            diff: diff,
            isLoading: false,
            errorMessage: diff.ok ? nil : diff.error,
            store: self,
            onRefresh: target.map { capturedTarget in
                { [weak self] in
                    guard let self else { return }
                    self.refreshFlightAnchorDiffPreview(
                        cwd: capturedTarget.cwd,
                        projectName: capturedTarget.projectName,
                        anchor: capturedTarget.anchor
                    )
                }
            }
        )
    }

    public func fetchFlightAnchorDiff(
        cwd: String,
        checkpointId: String,
        compareToCheckpointId: String? = nil
    ) {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCheckpointId = checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty, !trimmedCheckpointId.isEmpty else { return }
        let trimmedCompareId = compareToCheckpointId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedCompareId = (trimmedCompareId?.isEmpty == false) ? trimmedCompareId : nil
        let requestId = UUID().uuidString

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "flight_anchor_diff",
                "cwd": trimmedCwd,
                "checkpointId": trimmedCheckpointId,
                "requestId": requestId,
            ]
        )
        client.send(
            .flightAnchorDiff(
                requestId: requestId,
                cwd: trimmedCwd,
                checkpointId: trimmedCheckpointId,
                compareToCheckpointId: resolvedCompareId
            )
        )
    }

    public func rollbackToFlightAnchor(
        cwd: String,
        checkpointId: String,
        waveId: String? = nil,
        filePaths: [String]? = nil,
        reason: String? = nil,
        allowPeerOverlap: Bool? = nil,
        onCompleted: ((WaveCheckpointRollbackResultDTO) -> Void)? = nil
    ) {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCheckpointId = checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty, !trimmedCheckpointId.isEmpty else { return }
        guard !flightBusyAnchorIds.contains(trimmedCheckpointId) else { return }

        let trimmedWaveId = waveId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedWaveId = (trimmedWaveId?.isEmpty == false) ? trimmedWaveId : nil
        let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedReason = (trimmedReason?.isEmpty == false) ? trimmedReason : nil
        let requestId = UUID().uuidString

        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "flight_rollback_anchor",
                "cwd": trimmedCwd,
                "checkpointId": trimmedCheckpointId,
                "waveId": resolvedWaveId ?? "",
                "requestId": requestId,
            ]
        )

        flightLastFeedbackMessage = nil
        flightBusyAnchorIds.insert(trimmedCheckpointId)
        flightRollbackAnchorIdByRequestId[requestId] = trimmedCheckpointId
        flightRollbackRequestMetaById[requestId] = (
            cwd: trimmedCwd,
            waveId: resolvedWaveId,
            checkpointId: trimmedCheckpointId
        )
        if let onCompleted {
            flightRollbackCallbacksByRequestId[requestId] = onCompleted
        }
        flightRollbackTimeoutTasks[requestId]?.cancel()
        flightRollbackTimeoutTasks[requestId] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.flightRollbackTimeoutTasks.removeValue(forKey: requestId)
            self.flightRollbackRequestMetaById.removeValue(forKey: requestId)
            let anchorId = self.flightRollbackAnchorIdByRequestId.removeValue(forKey: requestId) ?? trimmedCheckpointId
            self.flightBusyAnchorIds.remove(anchorId)
            let timeoutMessage = "回退检查点超时，请稍后重试"
            self.flightLastFeedbackMessage = timeoutMessage
            self.showToast(timeoutMessage)
            if let callback = self.flightRollbackCallbacksByRequestId.removeValue(forKey: requestId) {
                callback(
                    WaveCheckpointRollbackResultDTO(
                        ok: false,
                        checkpointId: anchorId,
                        summary: timeoutMessage,
                        error: timeoutMessage
                    )
                )
            }
        }

        client.send(
            .flightRollbackAnchor(
                requestId: requestId,
                cwd: trimmedCwd,
                checkpointId: trimmedCheckpointId,
                waveId: resolvedWaveId,
                filePaths: filePaths,
                reason: resolvedReason,
                allowPeerOverlap: allowPeerOverlap
            )
        )
    }

    public func confirmSafeExclusiveRollback() {
        guard let conflict = pendingFlightPeerConflict else { return }
        let safePaths = conflict.safeRollbackPaths
        guard !safePaths.isEmpty else {
            pendingFlightPeerConflict = nil
            return
        }
        let resolvedCwd = conflict.repoRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        let cwd = resolvedCwd.isEmpty
            ? (selectedWorkspace?.cwd.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
            : resolvedCwd
        guard !cwd.isEmpty else { return }
        let anchorId = conflict.anchorId
        let waveId = conflict.waveId
        pendingFlightPeerConflict = nil
        rollbackToFlightAnchor(
            cwd: cwd,
            checkpointId: anchorId,
            waveId: waveId,
            filePaths: safePaths,
            reason: "仅回滚本任务独占文件"
        )
    }

    public func dismissPendingFlightPeerConflict() {
        pendingFlightPeerConflict = nil
    }

    // MARK: - Phase 1.4 情境轻提示静默与后台节流预水合

    public func dismissJitTrigger(_ kind: JitTriggerKind, snoozeDays: Int = 7, now: Date = Date()) {
        let days = max(1, snoozeDays)
        let until = now.addingTimeInterval(TimeInterval(days) * 86_400).timeIntervalSince1970
        userDefaults.set(until, forKey: kind.userDefaultsKey)
        jitSnoozeUntilByKind[kind] = until
    }

    public func isJitTriggerSnoozed(_ kind: JitTriggerKind, now: Date = Date()) -> Bool {
        let memUntil = jitSnoozeUntilByKind[kind] ?? 0
        let diskUntil = userDefaults.double(forKey: kind.userDefaultsKey)
        let until = max(memUntil, diskUntil)
        return until > now.timeIntervalSince1970
    }

    internal func scheduleBackgroundPrehydrationIfNeeded() {
        guard !Self.isRunningUnderXCTest, isConnected else { return }
        backgroundPrehydrationTask?.cancel()
        backgroundPrehydrationTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard !Task.isCancelled, let self, self.isConnected else { return }
            self.performBackgroundPrehydrationIfNeeded(now: Date())
        }
    }

    @discardableResult
    internal func performBackgroundPrehydrationIfNeeded(now: Date = Date()) -> (refreshedContextAblation: Bool, refreshedImmuneAudit: Bool) {
        guard isConnected else { return (false, false) }
        var refreshedContext = false
        var refreshedImmune = false

        let shouldRefreshContext: Bool = {
            guard let last = lastContextAblationPrehydrateAt else { return true }
            return now.timeIntervalSince(last) > Self.contextAblationPrehydrateIntervalSeconds
        }()
        if shouldRefreshContext {
            lastContextAblationPrehydrateAt = now
            refreshContextAblation(windowDays: 30)
            refreshedContext = true
        }

        let shouldRefreshImmune: Bool = {
            guard let last = lastImmuneAuditPrehydrateAt else { return true }
            return now.timeIntervalSince(last) > Self.immuneAuditPrehydrateIntervalSeconds
        }()
        if shouldRefreshImmune {
            lastImmuneAuditPrehydrateAt = now
            fetchImmuneAuditSummary(sinceDays: 30)
            refreshedImmune = true
        }

        return (refreshedContext, refreshedImmune)
    }

    public func fetchImmuneAuditSummary(sinceDays: Int = 30) {
        let clampedDays = max(1, min(sinceDays, 365))
        let requestId = UUID().uuidString
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "immune_audit_summary",
                "sinceDays": String(clampedDays),
                "requestId": requestId,
            ]
        )
        client.send(.immuneAuditSummary(requestId: requestId, sinceDays: clampedDays))
    }

    public func setImmuneRuleMode(ruleId: GraduatableImmuneRuleId, mode: ImmuneRuleExecutionMode) {
        guard immuneRuleModes[ruleId] != mode else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "set_immune_rule_mode",
                "ruleId": ruleId.rawValue,
                "mode": mode.rawValue,
            ]
        )
        immuneRuleModes[ruleId] = mode
        writeGuardConfigFile()
        lastSentRuntimeGuardrailConfigSignature = nil
        client.send(.runtimeGuardrailConfig(immuneRuleModes: immuneRuleModes.toWireDictionary()))
    }

    public func setSteeringAutonomyMode(_ mode: SteeringAutonomyMode) {
        guard steeringAutonomyMode != mode else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "set_steering_autonomy_mode",
                "mode": mode.rawValue,
            ]
        )
        steeringAutonomyMode = mode
        switch mode {
        case .observe:
            immuneRuleModes.shadowUnverifiedStop = .shadow
            immuneRuleModes.shadowChecklistIncomplete = .shadow
            immuneRuleModes.shadowCodeRedlineStop = .shadow
        case .assist:
            immuneRuleModes.shadowLoopBreaker = .softBlock
            immuneRuleModes.shadowEvidenceTamper = .softBlock
            immuneRuleModes.shadowUnverifiedStop = .shadow
            immuneRuleModes.shadowChecklistIncomplete = .shadow
            immuneRuleModes.shadowCodeRedlineStop = .shadow
        case .autopilot:
            immuneRuleModes.shadowLoopBreaker = .softBlock
            immuneRuleModes.shadowEvidenceTamper = .softBlock
            immuneRuleModes.shadowUnverifiedStop = .softBlock
            immuneRuleModes.shadowChecklistIncomplete = .softBlock
            immuneRuleModes.shadowCodeRedlineStop = .softBlock
        }
        writeGuardConfigFile()
        lastSentRuntimeGuardrailConfigSignature = nil
        client.send(
            .runtimeGuardrailConfig(
                immuneRuleModes: immuneRuleModes.toWireDictionary(),
                steeringAutonomyMode: mode.rawValue
            )
        )
    }

    /// 非抢焦点展示 6 秒「已拒绝 · 固化为规则」轻量条。
    func offerDeniedRuleDraft(_ draft: PolicyRulePrefillDraft) {
        deniedRuleDraftTask?.cancel()
        pendingDeniedRuleDraft = draft
        deniedRuleDraftTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 6_000_000_000)
            guard let self, !Task.isCancelled else { return }
            self.pendingDeniedRuleDraft = nil
        }
    }

    /// 打开设置页「自定义规则」并预填命令拦截草稿（由用户点击触发，不会在被动拒绝时抢焦点）。
    func openPolicyRuleDraftInSettings(_ draft: PolicyRulePrefillDraft) {
        SettingsNavigationModel.requestPendingPolicyRuleDraft(draft)
        requestOpenSettings(
            tab: .rulesAndAudit,
            rulesSubtab: .customRules,
            scrollTargetId: "vigil-add-rule-form"
        )
    }

    /// 打开设置页「自定义规则」并预填代码红线草稿（由用户点击触发，不会在被动提醒时抢焦点）。
    func openCodeRuleDraftInSettings(_ draft: CodeRulePrefillDraft) {
        SettingsNavigationModel.requestPendingCodeRuleDraft(draft)
        requestOpenSettings(
            tab: .rulesAndAudit,
            rulesSubtab: .customRules,
            scrollTargetId: "vigil-add-code-rule-form"
        )
    }

    private func cacheFlightTimeline(_ snapshot: FlightTimelineSnapshot) {
        let key = Self.flightTimelineCacheKey(cwd: snapshot.cwd, waveId: snapshot.waveId)
        guard !key.isEmpty else { return }
        flightTimelinesByKey[key] = snapshot
        flightTimelineCacheOrder.removeAll { $0 == key }
        flightTimelineCacheOrder.append(key)
        while flightTimelineCacheOrder.count > Self.maxCachedFlightTimelines {
            let evictedKey = flightTimelineCacheOrder.removeFirst()
            flightTimelinesByKey.removeValue(forKey: evictedKey)
        }
    }

    private func cacheFlightAnchorDiff(_ diff: FlightAnchorDiffResult) {
        let key = diff.checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return }
        flightAnchorDiffsById[key] = diff
        flightDiffCacheOrder.removeAll { $0 == key }
        flightDiffCacheOrder.append(key)
        while flightDiffCacheOrder.count > Self.maxCachedFlightDiffs {
            let evictedKey = flightDiffCacheOrder.removeFirst()
            flightAnchorDiffsById.removeValue(forKey: evictedKey)
        }
    }

    private func cacheImmuneTraceDetail(_ trace: ImmuneTraceDetailDTO, forKey key: String) {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        immuneTraceDetails[trimmed] = trace
        immuneTraceDetailOrder.removeAll { $0 == trimmed }
        immuneTraceDetailOrder.append(trimmed)
        while immuneTraceDetailOrder.count > Self.maxCachedImmuneTraceDetails {
            let evictedKey = immuneTraceDetailOrder.removeFirst()
            immuneTraceDetails.removeValue(forKey: evictedKey)
        }
    }

    private func setImmuneTraceFeedback(_ feedback: String, forKey key: String) {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        immuneTraceFeedbackById[trimmed] = feedback
        immuneTraceFeedbackOrder.removeAll { $0 == trimmed }
        immuneTraceFeedbackOrder.append(trimmed)
        while immuneTraceFeedbackOrder.count > Self.maxCachedImmuneTraceFeedback {
            let evictedKey = immuneTraceFeedbackOrder.removeFirst()
            immuneTraceFeedbackById.removeValue(forKey: evictedKey)
            previousImmuneFeedbackById.removeValue(forKey: evictedKey)
        }
    }

    private func removeImmuneTraceFeedback(forKey key: String) {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        immuneTraceFeedbackById.removeValue(forKey: trimmed)
        immuneTraceFeedbackOrder.removeAll { $0 == trimmed }
    }

    internal func recordCleanedHygieneSession(_ sessionId: String, paths: [String]) {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        cleanedHygieneSessionIds.insert(trimmed)
        cleanedHygienePathsBySessionId[trimmed, default: []].formUnion(paths)
        cleanedHygieneSessionOrder.removeAll { $0 == trimmed }
        cleanedHygieneSessionOrder.append(trimmed)
        while cleanedHygieneSessionOrder.count > Self.maxCleanedHygieneSessions {
            let evictedKey = cleanedHygieneSessionOrder.removeFirst()
            cleanedHygieneSessionIds.remove(evictedKey)
            cleanedHygienePathsBySessionId.removeValue(forKey: evictedKey)
        }
    }

    private func removeCleanedHygieneSession(_ sessionId: String) {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        cleanedHygieneSessionIds.remove(trimmed)
        cleanedHygienePathsBySessionId.removeValue(forKey: trimmed)
        cleanedHygieneSessionOrder.removeAll { $0 == trimmed }
    }

    private func scheduleImmuneFeedbackTimeout(requestId: String, traceId: String) {
        immuneFeedbackTimeoutTasksByRequestId[requestId]?.cancel()
        immuneFeedbackTimeoutTasksByRequestId[requestId] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.immuneFeedbackTimeoutTasksByRequestId.removeValue(forKey: requestId)
            guard let meta = self.immuneFeedbackRequestMetaByRequestId.removeValue(forKey: requestId) else {
                return
            }
            let hasNewerInFlight = self.immuneFeedbackRequestMetaByRequestId.values.contains { $0.traceId == traceId }
            if !hasNewerInFlight {
                self.previousImmuneFeedbackById.removeValue(forKey: traceId)
                self.setImmuneTraceFeedback(meta.previousValue, forKey: traceId)
                self.showToast("反馈提交超时，已恢复原状态")
            }
        }
    }

    private func clearInFlightImmuneFeedbackRequests() {
        for task in immuneFeedbackTimeoutTasksByRequestId.values {
            task.cancel()
        }
        immuneFeedbackTimeoutTasksByRequestId.removeAll()
        let pendingMeta = Array(immuneFeedbackRequestMetaByRequestId.values)
        immuneFeedbackRequestMetaByRequestId.removeAll()
        for meta in pendingMeta {
            if let previous = previousImmuneFeedbackById.removeValue(forKey: meta.traceId) {
                setImmuneTraceFeedback(previous, forKey: meta.traceId)
            } else {
                setImmuneTraceFeedback(meta.previousValue, forKey: meta.traceId)
            }
        }
    }

    private func clearInFlightFlightRollbackRequests() {
        for task in flightRollbackTimeoutTasks.values {
            task.cancel()
        }
        flightRollbackTimeoutTasks.removeAll()
        flightRollbackCallbacksByRequestId.removeAll()
        flightRollbackAnchorIdByRequestId.removeAll()
        flightRollbackRequestMetaById.removeAll()
        flightBusyAnchorIds.removeAll()
        flightDiffPreviewTimeoutTask?.cancel()
        flightDiffPreviewTimeoutTask = nil
    }

    // MARK: - Side-Channel /btw Ask

    public func btwSession(for waveId: String) -> BtwWaveSessionState? {
        let trimmed = waveId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return btwSessionsByWaveId[trimmed]
    }

    public func submitBtwAsk(waveId: String, sessionId: String, question: String) {
        let trimmedWaveId = waveId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSessionId = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedWaveId.isEmpty else { return }

        let existing = btwSessionsByWaveId[trimmedWaveId]
        let priorTurns = Array((existing?.turns ?? []).suffix(Self.maxBtwHistoryTurns))
        let trimmedQuestion = question.trimmingCharacters(in: .whitespacesAndNewlines)

        guard !trimmedQuestion.isEmpty else {
            let state = BtwWaveSessionState(
                waveId: trimmedWaveId,
                activeRequestId: nil,
                phase: .failed,
                currentQuestion: "",
                streamingAnswer: "",
                lastSeq: 0,
                turns: priorTurns,
                errorCode: "empty_question",
                userMessage: "请输入你想确认的问题"
            )
            storeBtwSession(state)
            return
        }

        if let oldReqId = existing?.activeRequestId, existing?.isInFlight == true {
            btwTimeoutTasksByWaveId.removeValue(forKey: trimmedWaveId)?.cancel()
            client.send(.btwAskCancel(requestId: oldReqId, waveId: trimmedWaveId))
        }

        guard isConnected else {
            let state = BtwWaveSessionState(
                waveId: trimmedWaveId,
                activeRequestId: nil,
                phase: .failed,
                currentQuestion: trimmedQuestion,
                streamingAnswer: "",
                lastSeq: 0,
                turns: priorTurns,
                errorCode: "network_error",
                userMessage: "守护进程未连接，请稍后重试"
            )
            storeBtwSession(state)
            setReadingOverlayActive(false, id: Self.btwReadingOverlayId(for: trimmedWaveId))
            return
        }

        let requestId = "btw-\(UUID().uuidString.prefix(12))"
        let state = BtwWaveSessionState(
            waveId: trimmedWaveId,
            activeRequestId: requestId,
            phase: .asking,
            currentQuestion: trimmedQuestion,
            streamingAnswer: "",
            lastSeq: 0,
            turns: priorTurns
        )
        storeBtwSession(state)
        setReadingOverlayActive(true, id: Self.btwReadingOverlayId(for: trimmedWaveId))
        scheduleBtwAskTimeout(waveId: trimmedWaveId, requestId: requestId)

        let historyPayload: [BtwEphemeralTurnDTO]? = priorTurns.isEmpty ? nil : priorTurns
        client.send(.btwAsk(
            requestId: requestId,
            waveId: trimmedWaveId,
            sessionId: trimmedSessionId,
            question: trimmedQuestion,
            history: historyPayload
        ))
    }

    public func cancelBtwAsk(waveId: String) {
        let trimmedWaveId = waveId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedWaveId.isEmpty else { return }

        btwTimeoutTasksByWaveId.removeValue(forKey: trimmedWaveId)?.cancel()
        guard var state = btwSessionsByWaveId[trimmedWaveId] else { return }

        let wasInFlight = state.isInFlight
        if wasInFlight, let activeRequestId = state.activeRequestId {
            client.send(.btwAskCancel(requestId: activeRequestId, waveId: trimmedWaveId))
        }
        state.activeRequestId = nil

        if wasInFlight {
            setReadingOverlayActive(false, id: Self.btwReadingOverlayId(for: trimmedWaveId))
            if !state.streamingAnswer.isEmpty {
                state.phase = .done
                state.errorCode = "cancelled"
                state.userMessage = "已停止生成"
                storeBtwSession(state)
            } else if !state.turns.isEmpty {
                state.phase = .done
                state.currentQuestion = state.turns.last?.question ?? ""
                state.errorCode = nil
                state.userMessage = nil
                storeBtwSession(state)
            } else {
                btwSessionsByWaveId.removeValue(forKey: trimmedWaveId)
                btwSessionOrder.removeAll { $0 == trimmedWaveId }
            }
        } else {
            setReadingOverlayActive(false, id: Self.btwReadingOverlayId(for: trimmedWaveId))
            storeBtwSession(state)
        }
    }

    public func dismissBtwSession(waveId: String) {
        let trimmedWaveId = waveId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedWaveId.isEmpty else { return }

        btwTimeoutTasksByWaveId.removeValue(forKey: trimmedWaveId)?.cancel()
        if let state = btwSessionsByWaveId.removeValue(forKey: trimmedWaveId),
           state.isInFlight,
           let activeRequestId = state.activeRequestId {
            client.send(.btwAskCancel(requestId: activeRequestId, waveId: trimmedWaveId))
        }
        btwSessionOrder.removeAll { $0 == trimmedWaveId }
        setReadingOverlayActive(false, id: Self.btwReadingOverlayId(for: trimmedWaveId))
        setInlineInputActive(id: Self.btwInlineInputId(for: trimmedWaveId), active: false)
    }

    public func openModelsSettingsForBtw() {
        requestOpenSettings(tab: .toolsAndRuntime, dataSourcesSubtab: .models)
    }

    private func handleBtwAskChunk(requestId: String, waveId: String, seq: Int, delta: String) {
        guard var state = btwSessionsByWaveId[waveId],
              state.activeRequestId == requestId,
              seq > state.lastSeq else {
            return
        }
        state.lastSeq = seq
        state.streamingAnswer += delta
        state.phase = .streaming
        btwSessionsByWaveId[waveId] = state
    }

    private func handleBtwAskResult(_ result: BtwAskResultDTO) {
        guard var state = btwSessionsByWaveId[result.waveId],
              state.activeRequestId == result.requestId else {
            return
        }
        btwTimeoutTasksByWaveId.removeValue(forKey: result.waveId)?.cancel()
        state.activeRequestId = nil
        setReadingOverlayActive(false, id: Self.btwReadingOverlayId(for: result.waveId))

        if result.ok {
            let finalAnswer = result.answer ?? state.streamingAnswer
            state.streamingAnswer = finalAnswer
            let turn = BtwEphemeralTurnDTO(
                question: state.currentQuestion,
                answer: finalAnswer,
                createdAt: Int64(Date().timeIntervalSince1970 * 1000),
                modelLabel: result.modelLabel
            )
            var nextTurns = state.turns
            nextTurns.append(turn)
            state.turns = Array(nextTurns.suffix(Self.maxBtwHistoryTurns))
            state.phase = .done
            state.modelLabel = result.modelLabel
            state.source = result.source
            state.latencyMs = result.latencyMs
            state.usage = result.usage
            state.redactedCount = result.redactedCount ?? 0
            state.errorCode = nil
            state.userMessage = nil
            state.fallbackPrompt = nil
            storeBtwSession(state)
            return
        }

        if result.errorCode == "no_credentials" || result.errorCode == "llm_disabled_by_policy" {
            state.phase = .fallback
            state.errorCode = result.errorCode
            state.userMessage = result.userMessage ?? Self.defaultBtwUserMessage(for: result.errorCode)
            state.fallbackPrompt = result.fallbackPrompt
            state.redactedCount = result.redactedCount ?? 0
            storeBtwSession(state)
            return
        }

        if result.errorCode == "cancelled" {
            if state.turns.isEmpty && state.streamingAnswer.isEmpty {
                btwSessionsByWaveId.removeValue(forKey: result.waveId)
                btwSessionOrder.removeAll { $0 == result.waveId }
            } else {
                state.phase = .done
                state.errorCode = "cancelled"
                state.userMessage = nil
                storeBtwSession(state)
            }
            return
        }

        state.phase = .failed
        state.errorCode = result.errorCode
        state.userMessage = result.userMessage ?? Self.defaultBtwUserMessage(for: result.errorCode)
        state.fallbackPrompt = result.fallbackPrompt
        state.redactedCount = result.redactedCount ?? state.redactedCount
        storeBtwSession(state)
    }

    private func scheduleBtwAskTimeout(waveId: String, requestId: String) {
        btwTimeoutTasksByWaveId.removeValue(forKey: waveId)?.cancel()
        btwTimeoutTasksByWaveId[waveId] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: Self.btwAskTimeoutNanoseconds)
            guard let self, !Task.isCancelled else { return }
            self.btwTimeoutTasksByWaveId.removeValue(forKey: waveId)
            guard var state = self.btwSessionsByWaveId[waveId],
                  state.activeRequestId == requestId,
                  state.isInFlight else {
                return
            }
            state.activeRequestId = nil
            state.phase = .failed
            state.errorCode = "timeout"
            state.userMessage = "回答超时（35s），可缩短问题或重试"
            self.btwSessionsByWaveId[waveId] = state
            self.setReadingOverlayActive(false, id: Self.btwReadingOverlayId(for: waveId))
        }
    }

    private func handleBtwOnDisconnect() {
        for task in btwTimeoutTasksByWaveId.values {
            task.cancel()
        }
        btwTimeoutTasksByWaveId.removeAll()
        for (waveId, var state) in btwSessionsByWaveId where state.isInFlight {
            state.activeRequestId = nil
            state.phase = .failed
            state.errorCode = "network_error"
            state.userMessage = "守护进程连接已断开，请稍后重试"
            btwSessionsByWaveId[waveId] = state
            setReadingOverlayActive(false, id: Self.btwReadingOverlayId(for: waveId))
        }
    }

    private func storeBtwSession(_ state: BtwWaveSessionState) {
        btwSessionOrder.removeAll { $0 == state.waveId }
        btwSessionOrder.append(state.waveId)
        btwSessionsByWaveId[state.waveId] = state

        while btwSessionsByWaveId.count > Self.maxCachedBtwSessions {
            let evictIndex = btwSessionOrder.firstIndex { candidate in
                candidate != state.waveId && btwSessionsByWaveId[candidate]?.isInFlight != true
            } ?? btwSessionOrder.firstIndex { $0 != state.waveId }
            guard let evictIndex else { break }
            let evictedWaveId = btwSessionOrder.remove(at: evictIndex)
            btwTimeoutTasksByWaveId.removeValue(forKey: evictedWaveId)?.cancel()
            btwSessionsByWaveId.removeValue(forKey: evictedWaveId)
            setReadingOverlayActive(false, id: Self.btwReadingOverlayId(for: evictedWaveId))
            setInlineInputActive(id: Self.btwInlineInputId(for: evictedWaveId), active: false)
        }
    }

    private static func btwReadingOverlayId(for waveId: String) -> String {
        "btw-\(waveId)"
    }

    private static func btwInlineInputId(for waveId: String) -> String {
        "btw-input-\(waveId)"
    }

    private static func defaultBtwUserMessage(for errorCode: String?) -> String {
        switch errorCode {
        case "no_credentials":
            return "未检测到可用模型凭证，已打包当前波次上下文"
        case "llm_disabled_by_policy":
            return "外部模型开关已关闭，开启后可直接旁路提问"
        case "auth_failed":
            return "模型凭证鉴权失败，请检查 Key 或代理配置"
        case "quota_or_upstream":
            return "模型服务暂时不可用或额度不足，请稍后重试"
        case "timeout":
            return "回答超时（30s），可缩短问题或重试"
        case "rate_limited":
            return "提问过于频繁，请稍等几秒再试"
        case "wave_not_found":
            return "当前波次上下文已归档或不存在"
        case "empty_question":
            return "请输入你想确认的问题"
        default:
            return "旁路问答请求失败，请稍后重试"
        }
    }

    func showToast(_ text: String) {
        toastGeneration += 1
        let generation = toastGeneration
        toastMessage = text
        toastTask?.cancel()
        toastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard let self, !Task.isCancelled, self.toastGeneration == generation else { return }
            self.toastMessage = nil
        }
    }
}
