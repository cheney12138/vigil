import SwiftUI

// ============================================================================
// NotchShape — 物理刘海感形状 + 轻量配色 / 徽标原语
//
// 设计要点：
// 1. 顶部整条边与屏幕物理上边缘无缝贴合（y == minY 处从 minX 直到 maxX）；
// 2. 左右上角是「反向小外耳」——顶部比岛体宽 `topEarWidth`，用三次贝塞尔
//    向内下方收到岛体侧边，形成经典灵动岛/刘海肩部；
// 3. 底部圆角随折叠/展开插值（14pt → 22pt），`animatableData` 保证过渡丝滑。
//
// macOS 26 避坑：本文件不使用任何 `.blur(...)` / `.compositingGroup()`，
// 所有质感动效仅依赖 fill / stroke / shadow（安全路径）。
// ============================================================================

public struct NotchShape: Shape {
    /// 顶部「反向外耳」的横向外扩宽度（岛体比头顶窄的差值）。
    public var topEarWidth: CGFloat
    /// 底部圆角半径。
    public var bottomRadius: CGFloat

    public static let collapsedCornerRadius: CGFloat = 14
    public static let expandedCornerRadius: CGFloat = 22
    public static let collapsedEarWidth: CGFloat = 6
    public static let expandedEarWidth: CGFloat = 10

    public init(topEarWidth: CGFloat = NotchShape.collapsedEarWidth,
                bottomRadius: CGFloat = NotchShape.collapsedCornerRadius) {
        self.topEarWidth = topEarWidth
        self.bottomRadius = bottomRadius
    }

    public var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(topEarWidth, bottomRadius) }
        set {
            topEarWidth = newValue.first
            bottomRadius = newValue.second
        }
    }

    public func path(in rect: CGRect) -> Path {
        let width = max(rect.width, 0.001)
        let height = max(rect.height, 0.001)
        let ear = min(max(topEarWidth, 0), width / 4, height / 2)
        let radius = min(max(bottomRadius, 0), max(0, (width - ear * 2) / 2), max(0, height - ear))
        // 0.5523 为正圆；0.62 让圆角略带 Apple 超椭圆张力。
        let cornerK: CGFloat = 0.62
        // 肩部控制点比例：越大越「薄」，越小越饱满。
        let shoulderK: CGFloat = 0.46

        var path = Path()
        // 顶部：整条边贴合屏幕物理上边缘
        path.move(to: CGPoint(x: rect.minX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))

        // 右上反向外耳：从顶部外扩点收进岛体侧边
        path.addCurve(
            to: CGPoint(x: rect.maxX - ear, y: rect.minY + ear),
            control1: CGPoint(x: rect.maxX - ear * (1 - shoulderK), y: rect.minY),
            control2: CGPoint(x: rect.maxX - ear, y: rect.minY + ear * (1 - shoulderK))
        )
        // 右侧边
        path.addLine(to: CGPoint(x: rect.maxX - ear, y: rect.maxY - radius))
        // 右下圆角
        path.addCurve(
            to: CGPoint(x: rect.maxX - ear - radius, y: rect.maxY),
            control1: CGPoint(x: rect.maxX - ear, y: rect.maxY - radius * (1 - cornerK)),
            control2: CGPoint(x: rect.maxX - ear - radius * (1 - cornerK), y: rect.maxY)
        )
        // 底部边
        path.addLine(to: CGPoint(x: rect.minX + ear + radius, y: rect.maxY))
        // 左下圆角
        path.addCurve(
            to: CGPoint(x: rect.minX + ear, y: rect.maxY - radius),
            control1: CGPoint(x: rect.minX + ear + radius * (1 - cornerK), y: rect.maxY),
            control2: CGPoint(x: rect.minX + ear, y: rect.maxY - radius * (1 - cornerK))
        )
        // 左侧边
        path.addLine(to: CGPoint(x: rect.minX + ear, y: rect.minY + ear))
        // 左上反向外耳
        path.addCurve(
            to: CGPoint(x: rect.minX, y: rect.minY),
            control1: CGPoint(x: rect.minX + ear, y: rect.minY + ear * (1 - shoulderK)),
            control2: CGPoint(x: rect.minX + ear * (1 - shoulderK), y: rect.minY)
        )

        path.closeSubpath()
        return path
    }
}

// MARK: - Palette（深黑磨砂物理刘海感）

enum PulsePalette {
    /// 健康：Apple systemGreen dark（克制高对比，不刺眼）
    static let emerald = Color(agentPulseHex: 0x30D158)
    /// 待确认暖金（去掉刺眼荧光橙感，专用于等待用户确认授权/回答问题）
    static let amber = Color(agentPulseHex: 0xE8B04B)
    /// 温和提示色（低饱和暖香槟/柔沙金，专用于未跑编译/测试、轻度关注等温和提示）
    static let warn = Color(agentPulseHex: 0xCEB682)
    /// 告警：Apple systemRed dark（利落珊瑚红）
    static let coral = Color(agentPulseHex: 0xFF6961)
    /// 次要强调：Apple systemCyan/Blue dark
    static let sky = Color(agentPulseHex: 0x64D2FF)
    /// 次要强调：Apple systemPurple dark
    static let violet = Color(agentPulseHex: 0xBF5AF2)

    /// 主底色（与物理刘海同色，保证融合）
    static let island = Color.black
    /// 一级可读白字（仅用于卡片主标题 / 选中 Tab 等第一焦点）
    static let primaryText = Color.white.opacity(0.96)
    /// 正文与列表主行（克制退后，不与主标题 0.96 争抢亮度）
    static let bodyText = Color.white.opacity(0.84)
    /// 次级灰（分区头 / 副行 / 标签）
    static let secondaryText = Color.white.opacity(0.60)
    /// 可读元数据底线（OLED 纯黑底保证可读对比度）
    static let metaText = Color.white.opacity(0.52)
    /// 三级灰（仅用于 `·` 分隔符与装饰性小图标，勿用于可读文案）
    static let tertiaryText = Color.white.opacity(0.36)
    /// 1px 细腻描边
    static let hairline = Color.white.opacity(0.085)
    /// 卡片填充（沉稳深曜石层）
    static let cardFill = Color.white.opacity(0.042)
    /// 卡片填充（选中 / 悬停）
    static let cardFillStrong = Color.white.opacity(0.09)
    /// 素白主按钮上的深墨前景色（统一替代零散的 0x0B0D12 / 0x071018 / 0x0A1018）
    static let darkButtonLabel = Color(agentPulseHex: 0x0B0D12)
    /// 柔和灰绿（用于已验真/已审阅类低干扰提示，替代各文件重复定义）
    static let mutedSage = Color(agentPulseHex: 0x7FA896)
    /// 浮层 / 引导气泡 / Toast 中性暗曜石底
    static let elevatedSurface = Color(agentPulseHex: 0x12151C)
}

/// 全灵动岛统一动效 Token（收口散落的 12+ 套 spring 与多档 easeOut 参数）。
enum NotchMotion {
    static let hover: Animation = .easeOut(duration: 0.14)
    static let press: Animation = .spring(response: 0.18, dampingFraction: 0.84)
    static let stateChange: Animation = .spring(response: 0.24, dampingFraction: 0.88)
    static let panelExpand: Animation = .spring(response: 0.36, dampingFraction: 0.84)
    static let panelCollapse: Animation = .spring(response: 0.20, dampingFraction: 0.92)
    static let drawerCollapseFade: Animation = .easeOut(duration: 0.10)
    static let contentResize: Animation = .spring(response: 0.22, dampingFraction: 0.92)
}

/// 灵动岛统一 6 级整数 pt 字阶（彻底消除 `.5pt` 碎片与 `<= 8pt` 不可读文字）。
enum NotchTypography {
    /// 14pt：Wave 主标题、审批/问答主问题
    static let heroTitle = Font.system(size: 14, weight: .semibold)
    /// 13pt：次级卡片 / 浮窗标题
    static let cardTitle = Font.system(size: 13, weight: .semibold)
    /// 12pt：微展栏 / 引导气泡 / 空态标题
    static let compactTitle = Font.system(size: 12, weight: .semibold)
    static let compactTitleBold = Font.system(size: 12, weight: .bold)
    /// 11pt：顶栏 Tab（选中 vs 未选中靠字重 + 亮度拉开）
    static let tabSelected = Font.system(size: 11, weight: .semibold)
    static let tabIdle = Font.system(size: 11, weight: .medium)
    /// 11pt：卡片内分区头（`代码改动 · N 文件`、`收起 N 个子任务`、状态标签）
    static let sectionHeader = Font.system(size: 11, weight: .semibold)
    /// 11pt：主行内容（文件名、子任务标题、审批命令/选项、交付回执摘要、进度说明）
    static let rowPrimary = Font.system(size: 11, weight: .medium)
    static let rowPrimaryStrong = Font.system(size: 11, weight: .semibold)
    static let rowPrimaryRegular = Font.system(size: 11, weight: .regular)
    static let rowPrimaryMono = Font.system(size: 11, weight: .medium, design: .monospaced)
    static let rowPrimaryMonoRegular = Font.system(size: 11, weight: .regular, design: .monospaced)
    /// 10pt：次级行（时间线 detail、symbols、子分组头、告警正文、遥测、横幅主按钮、展开提示）
    static let rowSecondary = Font.system(size: 10, weight: .medium)
    static let rowSecondaryStrong = Font.system(size: 10, weight: .semibold)
    static let rowSecondaryRegular = Font.system(size: 10, weight: .regular)
    static let rowSecondaryMono = Font.system(size: 10, weight: .medium, design: .monospaced)
    static let rowSecondaryMonoStrong = Font.system(size: 10, weight: .semibold, design: .monospaced)
    /// 9pt：微胶囊硬底线（×N、风险标、撞车、缓存、Diff 辅助栏、紧凑行内胶囊）
    static let microBadge = Font.system(size: 9, weight: .semibold)
    static let microBadgeBold = Font.system(size: 9, weight: .bold)
    static let microBadgeMedium = Font.system(size: 9, weight: .medium)
    static let microBadgeRounded = Font.system(size: 9, weight: .bold, design: .rounded)
    static let microBadgeMono = Font.system(size: 9, weight: .medium, design: .monospaced)
    static let microBadgeMonoStrong = Font.system(size: 9, weight: .semibold, design: .monospaced)
}

extension Color {
    /// 十六进制构造（如 0x34D399），避免散落的十进制色值。
    init(agentPulseHex hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0,
            opacity: 1.0
        )
    }
}

// MARK: - 语义配色辅助函数

func healthColor(_ level: HealthLevel) -> Color {
    switch level {
    case .healthy: return PulsePalette.emerald
    case .watch: return PulsePalette.warn
    case .alert: return PulsePalette.coral
    }
}

func evidenceColor(_ level: EvidenceLevel) -> Color {
    switch level {
    case .verifiedPass: return PulsePalette.emerald
    case .runtimeProbed: return PulsePalette.sky
    case .unverifiedMutation: return PulsePalette.warn
    case .failingLoop: return PulsePalette.coral
    case .staticOnly: return PulsePalette.secondaryText
    }
}

func evidenceIcon(_ level: EvidenceLevel) -> String {
    switch level {
    case .verifiedPass: return "checkmark.seal.fill"
    case .runtimeProbed: return "waveform"
    case .unverifiedMutation: return "questionmark.circle.fill"
    case .failingLoop: return "arrow.triangle.2.circlepath"
    case .staticOnly: return "book.closed.fill"
    }
}

func phaseColor(_ phase: EpisodePhase) -> Color {
    switch phase {
    case .exploring: return PulsePalette.sky
    case .mutating: return PulsePalette.violet
    case .verifying: return PulsePalette.emerald
    case .recovering: return PulsePalette.coral
    }
}

func lifecycleColor(_ state: LifecycleState) -> Color {
    switch state {
    case .idle: return PulsePalette.secondaryText
    case .thinking: return PulsePalette.sky
    case .executingTool: return PulsePalette.violet
    case .waitingUser: return PulsePalette.amber
    case .compacting: return PulsePalette.sky
    case .aborted: return PulsePalette.coral
    case .stalled: return PulsePalette.coral
    }
}

func severityColor(_ severity: RuleAlertSeverity) -> Color {
    switch severity {
    case .watch: return PulsePalette.warn
    case .alert: return PulsePalette.coral
    }
}

// MARK: - 共享原语

/// 静态状态点（连接状态 / 会话红绿灯），用同心半透明圆环取代离屏阴影。
struct StatusDot: View {
    let color: Color
    var size: CGFloat = 7
    var glowing: Bool = true

    var body: some View {
        ZStack {
            if glowing {
                Circle()
                    .fill(color.opacity(0.20))
                    .frame(width: size + 4, height: size + 4)
            }
            Circle()
                .fill(color)
                .frame(width: size, height: size)
        }
        .frame(width: size, height: size)
    }
}

/// 呼吸脉搏点（折叠态左耳的主角，零 `.blur` / `.compositingGroup`）。
struct BreathingDot: View {
    enum MotionStyle: Equatable {
        /// 静止（空闲灰点 / 展开休眠）。
        case still
        /// 平稳呼吸（运行中绿点）。
        case calmBreath
        /// 急促呼吸（警告 / 待确认黄点）。
        case urgentBreath
        /// 弹性跳动（异常告警红点）。
        case bounce
    }

    let color: Color
    var diameter: CGFloat = 7
    /// 关闭呼吸动效（如「未连接」或展开遮盖时的静默休眠态）。
    var animated: Bool = true
    /// 可选显式动效节奏；缺省时由 `animated` 映射到 `.calmBreath` / `.still`。
    var motionStyle: MotionStyle? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var breathing = false

    private var effectiveStyle: MotionStyle {
        guard animated, !reduceMotion else { return .still }
        return motionStyle ?? .calmBreath
    }

    private var showsCalmStaticHalo: Bool {
        animated && reduceMotion && (motionStyle ?? .calmBreath) != .still
    }

    var body: some View {
        let halo = diameter * 2.1
        Group {
            if effectiveStyle == .bounce && !reduceMotion {
                bouncingDot(halo: halo)
            } else {
                breathingDot(halo: halo)
            }
        }
        .frame(width: halo, height: halo)
        .onAppear {
            updateBreathing(style: effectiveStyle)
        }
        .onChange(of: effectiveStyle) { _, newStyle in
            updateBreathing(style: newStyle)
        }
        .onChange(of: reduceMotion) { _, _ in
            updateBreathing(style: effectiveStyle)
        }
    }

    private func breathingDot(halo: CGFloat) -> some View {
        let isUrgent = effectiveStyle == .urgentBreath
        let haloOpacityMin = isUrgent ? 0.14 : 0.18
        let haloOpacityMax = isUrgent ? 0.95 : 0.85
        let coreScaleMax: CGFloat = isUrgent ? 1.15 : 1.08
        let coreScaleMin: CGFloat = isUrgent ? 0.84 : 0.88
        let staticHaloOpacity = showsCalmStaticHalo ? 0.24 : 0

        return ZStack {
            Circle()
                .fill(color.opacity(isUrgent ? 0.38 : 0.30))
                .frame(width: halo, height: halo)
                .scaleEffect(effectiveStyle == .still ? (showsCalmStaticHalo ? 0.78 : 0.42) : (breathing ? 1.04 : 0.42))
                .opacity(effectiveStyle == .still ? staticHaloOpacity : (breathing ? haloOpacityMin : haloOpacityMax))
            Circle()
                .fill(color)
                .frame(width: diameter, height: diameter)
                .scaleEffect(effectiveStyle == .still ? 1.0 : (breathing ? coreScaleMax : coreScaleMin))
        }
    }

    private func bouncingDot(halo: CGFloat) -> some View {
        TimelineView(.animation(paused: reduceMotion || effectiveStyle != .bounce)) { context in
            let period = 1.05
            let phase = context.date.timeIntervalSinceReferenceDate
                .truncatingRemainder(dividingBy: period) / period
            let p = phase < 0 ? phase + 1 : phase

            let ring1 = pulseRingState(for: p, peakOpacity: 0.82)
            let ring2Phase = (p + 0.34).truncatingRemainder(dividingBy: 1.0)
            let ring2 = pulseRingState(for: ring2Phase, peakOpacity: 0.52)

            return ZStack {
                Circle()
                    .stroke(color.opacity(ring1.opacity), lineWidth: 1.25)
                    .frame(width: halo, height: halo)
                    .scaleEffect(ring1.scale)

                Circle()
                    .stroke(color.opacity(ring2.opacity), lineWidth: 1.0)
                    .frame(width: halo, height: halo)
                    .scaleEffect(ring2.scale)

                Circle()
                    .fill(color)
                    .frame(width: diameter, height: diameter)
            }
        }
    }

    private func pulseRingState(for phase: Double, peakOpacity: Double) -> (scale: CGFloat, opacity: Double) {
        let activeWindow = 0.72
        guard phase < activeWindow else {
            return (0.48, 0)
        }
        let u = phase / activeWindow
        let eased = 1.0 - pow(1.0 - u, 2.2)
        let scale = 0.48 + 0.64 * CGFloat(eased)
        let opacity = peakOpacity * (1.0 - eased)
        return (scale, opacity)
    }

    private func updateBreathing(style: MotionStyle) {
        guard !reduceMotion else {
            withAnimation(.linear(duration: 0)) {
                breathing = false
            }
            return
        }
        switch style {
        case .calmBreath:
            breathing = false
            withAnimation(.easeInOut(duration: 1.20).repeatForever(autoreverses: true)) {
                breathing = true
            }
        case .urgentBreath:
            breathing = false
            withAnimation(.easeInOut(duration: 0.52).repeatForever(autoreverses: true)) {
                breathing = true
            }
        case .still, .bounce:
            withAnimation(.linear(duration: 0)) {
                breathing = false
            }
        }
    }
}

/// 1px 细腻分隔线。
struct Hairline: View {
    var body: some View {
        Rectangle()
            .fill(PulsePalette.hairline)
            .frame(height: 0.75)
    }
}
