import Foundation

// ============================================================================
// VigilPreferences — strongly-typed settings enums & UserDefaults keys.
// ============================================================================

/// 灵动岛在多显示器环境下的屏幕锚定策略。
public enum ScreenPlacementMode: String, CaseIterable, Equatable, Sendable {
    case followMouse = "follow_mouse"
    case primaryDisplay = "primary_display"
    case builtInNotch = "built_in_notch"

    public var title: String {
        switch self {
        case .followMouse: return "跟随鼠标屏幕"
        case .primaryDisplay: return "固定主显示器"
        case .builtInNotch: return "固定内建刘海屏"
        }
    }

    public var summary: String {
        switch self {
        case .followMouse: return "鼠标移到哪块屏幕，灵动岛就平滑跟到哪块屏幕顶部"
        case .primaryDisplay: return "始终固定在系统主显示器顶部，不随鼠标跨屏迁移"
        case .builtInNotch: return "优先锚定 MacBook 内建刘海屏，合盖外接时自动退回主屏"
        }
    }
}

/// 鼠标悬停在折叠态刘海时自动展开的驻留延迟预设。
public enum HoverDelayPreset: String, CaseIterable, Equatable, Sendable {
    case fast = "fast"
    case standard = "standard"
    case relaxed = "relaxed"

    public var title: String {
        switch self {
        case .fast: return "灵敏 100ms"
        case .standard: return "标准 160ms"
        case .relaxed: return "防误触 280ms"
        }
    }

    public var nanoseconds: UInt64 {
        switch self {
        case .fast: return 100_000_000
        case .standard: return 160_000_000
        case .relaxed: return 280_000_000
        }
    }

    public var milliseconds: Int {
        switch self {
        case .fast: return 100
        case .standard: return 160
        case .relaxed: return 280
        }
    }
}

/// 并行任务完成轻量微展（Completion Peek）的自动停留时长预设。
public enum PeekDurationPreset: String, CaseIterable, Equatable, Sendable {
    case brief = "brief"
    case standard = "standard"
    case lingering = "lingering"

    public var title: String {
        switch self {
        case .brief: return "紧凑 1.2s"
        case .standard: return "标准 1.85s"
        case .lingering: return "从容 3.0s"
        }
    }

    public var seconds: Double {
        switch self {
        case .brief: return 1.2
        case .standard: return 1.85
        case .lingering: return 3.0
        }
    }
}

/// 收起态主动告警冒泡胶囊的自动停留时长预设。
public enum AlertDurationPreset: String, CaseIterable, Equatable, Sendable {
    case short = "short"
    case standard = "standard"
    case long = "long"

    public var title: String {
        switch self {
        case .short: return "4 秒"
        case .standard: return "6 秒"
        case .long: return "10 秒"
        }
    }

    public var seconds: Double {
        switch self {
        case .short: return 4.0
        case .standard: return 6.0
        case .long: return 10.0
        }
    }
}

/// 网络中断静默自动重试的最大连续次数上限预设。
public enum AutoRetryLimitPreset: Int, CaseIterable, Equatable, Sendable {
    case one = 1
    case two = 2
    case three = 3
    case five = 5

    public var title: String { "\(rawValue) 次" }
}

/// 前台聚焦宿主时的授权弹窗退让策略。
public enum ForegroundDeferralMode: String, CaseIterable, Equatable, Sendable, Codable {
    case all = "all"
    case guiOnly = "gui_only"
    case off = "off"

    public var title: String {
        switch self {
        case .all: return "全部前台退让"
        case .guiOnly: return "仅 GUI 退让"
        case .off: return "始终灵动岛"
        }
    }

    public var summary: String {
        switch self {
        case .all: return "当前聚焦在发起请求的 GUI 面板或 TUI 窗口时，0ms 退让给原生弹窗；在其他面板或后台窗口时由灵动岛接管"
        case .guiOnly: return "仅 Antigravity / 桌面宿主聚焦当前面板时退让；终端 TUI 始终由灵动岛便捷弹出"
        case .off: return "无论宿主是否在前台，统一在灵动岛弹出便捷直答与授权卡片"
        }
    }
}

/// 顶部已完成任务 Tab 的留存时长预设（分钟）。
public enum CompletedTabRetentionPreset: Int, CaseIterable, Equatable, Sendable {
    case fifteenMinutes = 15
    case thirtyMinutes = 30
    case oneHour = 60
    case twoHours = 120

    public var title: String {
        switch self {
        case .fifteenMinutes: return "15 分钟"
        case .thirtyMinutes: return "30 分钟"
        case .oneHour: return "1 小时"
        case .twoHours: return "2 小时"
        }
    }
}

/// 顶部任务 Tab 常驻槽位上限预设（仅约束已完成任务，运行中/待确认任务永不裁剪）。
public enum MaxWorkspaceTabsPreset: Int, CaseIterable, Equatable, Sendable {
    case three = 3
    case four = 4
    case six = 6
    case eight = 8

    public var title: String { "\(rawValue) 个" }
}

/// Claude 3D 手办形态预设（自动亮灯 / 固定原版陶土 / 固定星芒台灯）。
public enum ClaudeMascotVariant: String, CaseIterable, Equatable, Sendable {
    case auto = "auto"
    case classic = "classic"
    case lamp = "lamp"

    public var title: String {
        switch self {
        case .auto: return "自动亮灯"
        case .classic: return "呆萌陶土"
        case .lamp: return "星芒台灯"
        }
    }

    public var next: ClaudeMascotVariant {
        switch self {
        case .auto: return .classic
        case .classic: return .lamp
        case .lamp: return .auto
        }
    }
}

/// Pi 3D 手办积木配色预设（官方三色 / 官方黑白）。
public enum PiMascotVariant: String, CaseIterable, Equatable, Sendable {
    case triColor = "tricolor"
    case monochrome = "monochrome"

    public var title: String {
        switch self {
        case .triColor: return "三色积木"
        case .monochrome: return "黑白积木"
        }
    }

    public var next: PiMascotVariant {
        switch self {
        case .triColor: return .monochrome
        case .monochrome: return .triColor
        }
    }
}

/// DeepSeek Harness (`dsh`) 3D 手办双皮肤预设（深海小蓝鲸 / 鲸鱼娘）。
public enum DshMascotVariant: String, CaseIterable, Equatable, Sendable {
    case whale = "whale"
    case whaleGirl = "whale_girl"

    public var title: String {
        switch self {
        case .whale: return "深海小蓝鲸"
        case .whaleGirl: return "鲸鱼娘"
        }
    }

    public var next: DshMascotVariant {
        switch self {
        case .whale: return .whaleGirl
        case .whaleGirl: return .whale
        }
    }
}

/// GitHub Copilot 3D 手办形态预设（自动切换 / 固定飞行员平视 / 固定浮空仰视）。
public enum CopilotMascotVariant: String, CaseIterable, Equatable, Sendable {
    case auto = "auto"
    case classic = "classic"
    case hover = "hover"

    public var title: String {
        switch self {
        case .auto: return "自动切换"
        case .classic: return "飞行员平视"
        case .hover: return "浮空仰视"
        }
    }

    public var next: CopilotMascotVariant {
        switch self {
        case .auto: return .classic
        case .classic: return .hover
        case .hover: return .auto
        }
    }
}

/// 任务卡片顶部 3D 手办与标题信息流布局预设（方案 C 右上伴生 / 方案 A 左侧 Hero）。
public enum WaveHeaderMascotLayout: String, CaseIterable, Identifiable, Equatable, Sendable {
    case rightCompanion = "right_companion"
    case leftHero = "left_hero"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .rightCompanion: return "右上伴生"
        case .leftHero: return "左侧 Hero"
        }
    }

    public var subtitle: String {
        switch self {
        case .rightCompanion: return "左侧信息流统一对齐，右上角 56pt 手办陪跑"
        case .leftHero: return "左上 50pt 立体手办跨两行，下方信息通栏"
        }
    }

    public var summary: String { subtitle }

    public var toggled: WaveHeaderMascotLayout {
        switch self {
        case .rightCompanion: return .leftHero
        case .leftHero: return .rightCompanion
        }
    }
}

/// 灵动岛首次展开 3 步微型交互引导步骤。
public enum OnboardingGuideStep: Int, CaseIterable, Identifiable, Equatable, Sendable {
    case mascotNarrate = 0
    case jumpToHost = 1
    case keyboardShortcuts = 2

    public var id: Int { rawValue }

    public var stepNumber: Int { rawValue + 1 }

    public var totalSteps: Int { Self.allCases.count }

    public var isLast: Bool { self == .keyboardShortcuts }

    public var next: OnboardingGuideStep? {
        OnboardingGuideStep(rawValue: rawValue + 1)
    }

    public var icon: String {
        switch self {
        case .mascotNarrate: return "sparkles"
        case .jumpToHost: return "arrow.up.right"
        case .keyboardShortcuts: return "bell.badge"
        }
    }

    public var title: String {
        switch self {
        case .mascotNarrate: return "戳 3D 手办触发 AI 解读"
        case .jumpToHost: return "点状态行 ↗ 回原窗口"
        case .keyboardShortcuts: return "灵动岛直批与跨应用提醒"
        }
    }

    public var message: String {
        switch self {
        case .mascotNarrate:
            return "任务结束后直接点击 3D 手办，按需用外部模型总结实质改动与关键取舍。"
        case .jumpToHost:
            return "状态耗时末尾的 ↗ 平时保持极简，悬停显「回窗口」，轻点精准切回对应终端或 IDE。"
        case .keyboardShortcuts:
            return "悬停或点击灵动岛即可展开控制台；遇到 Hook 门禁可在岛内直接审批，宿主原生待确认时会自动弹出跨应用提醒，一键跳回原窗口处理。"
        }
    }
}

/// 统一管理 `UserDefaults` 持久化 Key，确保既有 key 向后兼容。
public enum VigilPreferenceKeys {
    public static let screenPlacement = "vigil.screenPlacement"
    public static let hoverToExpandEnabled = "vigil.hoverToExpandEnabled"
    public static let hoverExpandDelayPreset = "vigil.hoverExpandDelayPreset"
    public static let isPinned = "AgentPulse.isPinned"
    public static let autoExpandOnApproval = "vigil.autoExpandOnApproval"
    public static let completionPeekEnabled = "vigil.completionPeekEnabled"
    public static let completionPeekDurationPreset = "vigil.completionPeekDurationPreset"
    public static let alertBannerEnabled = "vigil.alertBannerEnabled"
    public static let alertBannerDurationPreset = "vigil.alertBannerDurationPreset"
    public static let allowBackgroundTabSwitchApproval = "vigil.allowBackgroundTabSwitchApproval"
    public static let restorePanelAfterBackgroundApproval = "vigil.restorePanelAfterBackgroundApproval"
    public static let autoRetryEnabled = "vigil.autoRetryNetworkErrors"
    public static let autoRetryLimitPreset = "vigil.autoRetryLimitPreset"
    public static let foregroundDeferralMode = "vigil.foregroundDeferralMode"
    public static let completedTabRetentionMinutes = "vigil.completedTabRetentionMinutes"
    public static let maxWorkspaceTabs = "vigil.maxWorkspaceTabs"
    public static let runtimeGuardrailHintsEnabled = "vigil.runtimeGuardrailHintsEnabled"
    public static let dangerousCommandGuardEnabled = "vigil.dangerousCommandGuardEnabled"
    public static let headlessGitGuardEnabled = "vigil.headlessGitGuardEnabled"
    public static let claudeMascotVariant = "vigil.claudeMascotVariant"
    public static let piMascotVariant = "vigil.piMascotVariant"
    public static let dshMascotVariant = "vigil.dshMascotVariant"
    public static let copilotMascotVariant = "AgentPulse.copilotMascotVariant"
    public static let waveHeaderMascotLayout = "vigil.waveHeaderMascotLayout"
    public static let hasCompletedOnboardingGuide = "vigil.hasCompletedOnboardingGuide"
    public static let showSessionTokenUsage = "vigil.showSessionTokenUsage"
}
