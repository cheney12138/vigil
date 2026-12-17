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
        case .builtInNotch: return "固定在 MacBook 内建刘海屏；合盖外接时自动切到主屏"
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
        case .fast: return "较快 100ms"
        case .standard: return "默认 160ms"
        case .relaxed: return "延迟 280ms（防误触）"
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
        case .brief: return "较短 1.2s"
        case .standard: return "默认 1.85s"
        case .lingering: return "较长 3.0s"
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
        case .all: return "桌面端与终端都用原弹窗"
        case .guiOnly: return "仅桌面端用原弹窗"
        case .off: return "始终用灵动岛"
        }
    }

    public var summary: String {
        switch self {
        case .all: return "当前正在使用发起请求的桌面端（Antigravity / Codex / WorkBuddy）或终端窗口时，直接显示原窗口弹窗；切到其他窗口时由灵动岛接管提醒"
        case .guiOnly: return "仅在当前正在使用 Antigravity / Codex 桌面端 / WorkBuddy 窗口时显示原窗口弹窗；终端命令行始终由灵动岛弹窗处理"
        case .off: return "无论桌面端还是终端是否在前台，统一在灵动岛弹出确认与回答卡片"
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
        case .rightCompanion: return "图标放右上角"
        case .leftHero: return "图标放左上角"
        }
    }

    public var subtitle: String {
        switch self {
        case .rightCompanion: return "左侧信息统一对齐，右上角显示 56pt 工具图标"
        case .leftHero: return "左上角显示 50pt 立体图标，下方信息通栏展示"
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
        case .mascotNarrate: return "arrow.up.forward.app"
        case .jumpToHost: return "ellipsis.circle"
        case .keyboardShortcuts: return "bell.badge"
        }
    }

    public var title: String {
        switch self {
        case .mascotNarrate: return "点击左侧 AI 图标快速切回原窗口"
        case .jumpToHost: return "右上角 ··· 可干预任务或按需 AI 解读"
        case .keyboardShortcuts: return "切去忙别的，也不漏审批"
        }
    }

    public var message: String {
        switch self {
        case .mascotNarrate:
            return "点一下任务卡左侧 AI 图标即可精准切回发起任务的终端或编辑器（无头工单则直接打开任务页），避免误触额外消耗。"
        case .jumpToHost:
            return "需要插话纠偏、暂停下一步或按需生成 AI 解读时，点任务卡右上角 ··· 展开操作条；你不点，绝不偷偷花 Token。"
        case .keyboardShortcuts:
            return "高危命令和 Hook 审批可以直接在灵动岛点「允许 / 拒绝」；原窗口弹窗长时间未处理时也会自动弹出提醒。"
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
    public static let hygieneOverloadPeekEnabled = "vigil.hygieneOverloadPeekEnabled"
    public static let hygieneSnoozeRecords = "vigil.hygiene.snoozeRecords"
    public static let hygieneCompletionPeekShownSessionIds = "vigil.hygiene.completionPeekShownSessionIds"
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
    public static let hasCompletedSettingsTour = "vigil.hasCompletedSettingsTour"
    public static let showSessionTokenUsage = "vigil.showSessionTokenUsage"
    public static let showInlinePulseMonitor = "vigil.showInlinePulseMonitor"
    public static let migratedCardDisplayOptionalMetricsOffV1 = "vigil.migration.cardDisplayOptionalMetricsOff.v1"
    public static let agyIslandQuestionReplyEnabled = "vigil.agyIslandQuestionReplyEnabled"
    public static let jitSnoozeUnusedRulesUntil = "vigil.jitSnoozeUnusedRulesUntil"
    public static let jitSnoozeImmuneReadyUntil = "vigil.jitSnoozeImmuneReadyUntil"
    public static let jitSnoozePlaybookUntil = "vigil.jitSnoozePlaybookUntil"
}

/// 情境触发轻提示类别（支持 7 天静默持久化）。
public enum JitTriggerKind: String, CaseIterable, Equatable, Sendable {
    case unusedRules
    case immuneReady
    case workflowRecommendation

    public var userDefaultsKey: String {
        switch self {
        case .unusedRules:
            return VigilPreferenceKeys.jitSnoozeUnusedRulesUntil
        case .immuneReady:
            return VigilPreferenceKeys.jitSnoozeImmuneReadyUntil
        case .workflowRecommendation:
            return VigilPreferenceKeys.jitSnoozePlaybookUntil
        }
    }
}
