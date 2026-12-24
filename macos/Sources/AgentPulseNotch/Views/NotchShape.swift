import SwiftUI

// ============================================================================
// NotchShape — 物理刘海感形状 + 轻量配色 / 徽标原语
//
// 设计要点：
// 1. 顶部整条边与屏幕物理上边缘无缝贴合（y == minY 处从 minX 直到 maxX）；
// 2. 左右上角是「反向小外耳」——顶部比岛体宽 `topEarWidth`，用三次贝塞尔
//    向内下方收到岛体侧边，形成经典灵动岛/刘海肩部；
// 3. 底部圆角随折叠/展开插值（14pt → 20pt），`animatableData` 保证过渡丝滑。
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
    public static let expandedCornerRadius: CGFloat = 20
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

/// 精确截取 `NotchShape` 底部左右超椭圆弯角半腰之间的底缘轮廓，整体上移 `0.5pt` 置于外轮廓内侧，
/// 供 `NotchRootView` 直接 `.stroke(..., style: StrokeStyle(lineWidth: 1.0, lineCap: .round))`，零 `.mask` / 零 `.blur`。
public struct NotchBottomRimShape: Shape {
    public var topEarWidth: CGFloat
    public var bottomRadius: CGFloat

    public init(
        topEarWidth: CGFloat = NotchShape.collapsedEarWidth,
        bottomRadius: CGFloat = NotchShape.collapsedCornerRadius
    ) {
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
        let cornerK: CGFloat = 0.62
        let baseY = rect.maxY - min(0.5, height * 0.25)

        var path = Path()
        guard radius > 0.5 else {
            path.move(to: CGPoint(x: rect.minX + ear, y: baseY))
            path.addLine(to: CGPoint(x: rect.maxX - ear, y: baseY))
            return path
        }

        // De Casteljau 细分：t = 0.345 时恰好落在 x ≈ topEarWidth + bottomRadius * 0.45 弯角半腰
        let tSplit: CGFloat = 0.345
        let leftCurve = Self.splitCubicBezier(
            p0: CGPoint(x: rect.minX + ear + radius, y: baseY),
            p1: CGPoint(x: rect.minX + ear + radius * (1 - cornerK), y: baseY),
            p2: CGPoint(x: rect.minX + ear, y: baseY - radius * (1 - cornerK)),
            p3: CGPoint(x: rect.minX + ear, y: baseY - radius),
            t: tSplit
        )
        let rightCurve = Self.splitCubicBezier(
            p0: CGPoint(x: rect.maxX - ear - radius, y: baseY),
            p1: CGPoint(x: rect.maxX - ear - radius * (1 - cornerK), y: baseY),
            p2: CGPoint(x: rect.maxX - ear, y: baseY - radius * (1 - cornerK)),
            p3: CGPoint(x: rect.maxX - ear, y: baseY - radius),
            t: tSplit
        )

        path.move(to: leftCurve.p3)
        path.addCurve(to: leftCurve.p0, control1: leftCurve.p2, control2: leftCurve.p1)
        path.addLine(to: rightCurve.p0)
        path.addCurve(to: rightCurve.p3, control1: rightCurve.p1, control2: rightCurve.p2)
        return path
    }

    private static func splitCubicBezier(
        p0: CGPoint,
        p1: CGPoint,
        p2: CGPoint,
        p3: CGPoint,
        t: CGFloat
    ) -> (p0: CGPoint, p1: CGPoint, p2: CGPoint, p3: CGPoint) {
        let q0 = lerp(p0, p1, t)
        let q1 = lerp(p1, p2, t)
        let q2 = lerp(p2, p3, t)
        let r0 = lerp(q0, q1, t)
        let r1 = lerp(q1, q2, t)
        let s0 = lerp(r0, r1, t)
        return (p0, q0, r0, s0)
    }

    private static func lerp(_ a: CGPoint, _ b: CGPoint, _ t: CGFloat) -> CGPoint {
        CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
    }
}

// MARK: - Palette（C · Silk Horizon 绸光浮层：物理纯黑底座 + 冷调空气微面）

enum PulsePalette {
    /// 健康：清润翡翠绿（低刺眼度，与冷调绸光融合）
    static let emerald = Color(agentPulseHex: 0x4BC48A)
    /// 待确认暖金（去掉刺眼荧光橙感，专用于等待用户确认授权/回答问题）
    static let amber = Color(agentPulseHex: 0xE2AA50)
    /// 温和提示色（低饱和暖香槟/柔沙金，专用于未跑编译/测试、轻度关注等温和提示）
    static let warn = Color(agentPulseHex: 0xD1B884)
    /// 告警：Apple systemRed dark（利落珊瑚红）
    static let coral = Color(agentPulseHex: 0xE7635B)
    /// 次要强调：Silk Horizon 空气冰蓝（比高饱和荧光蓝更轻盈耐看）
    static let sky = Color(agentPulseHex: 0x6CB8F6)
    /// 次要强调：柔雾淡紫（降低刺眼荧光感）
    static let violet = Color(agentPulseHex: 0xB794F6)

    /// 主底色（与 MacBook 物理刘海同色，保证 XDR 屏无缝融合）
    static let island = Color.black
    /// 一级可读白字（微冷调象牙白，仅用于主标题与选中 Tab）
    static let primaryText = Color(agentPulseHex: 0xF5F6F8)
    /// 正文与列表主行（与主标题拉开清晰灰阶层级，减少压迫感）
    static let bodyText = Color(agentPulseHex: 0xE5E7ED)
    /// 次级灰（分区头 / 副行 / 标签）
    static let secondaryText = Color(agentPulseHex: 0x9DA2AD)
    /// 可读元数据底线（OLED 纯黑底保证可读对比度）
    static let metaText = Color(agentPulseHex: 0x6C717D)
    /// 三级灰（仅用于 `·` 分隔符与装饰性小图标，勿用于可读文案）
    static let tertiaryText = Color(agentPulseHex: 0xDCE4F2).opacity(0.30)
    /// 1px 细腻描边（冷调轻雾）
    static let hairline = Color(agentPulseHex: 0xE2EAF8).opacity(0.07)
    /// 卡片填充（无框轻空气浮面）
    static let cardFill = Color(agentPulseHex: 0xEBF2FF).opacity(0.026)
    /// 运行中主卡浮面（比静态稍亮一点点，不靠硬边框区分）
    static let cardFillRunning = Color(agentPulseHex: 0xEBF2FF).opacity(0.036)
    /// 卡片填充（选中 / 悬停）
    static let cardFillStrong = Color(agentPulseHex: 0xEBF2FF).opacity(0.08)
    /// Silk 子区极轻空气面（默认 2.4%，悬停微亮至 4.6%，零硬描边）
    static let silkSubFill = Color(agentPulseHex: 0xEBF2FF).opacity(0.024)
    static let silkSubFillHover = Color(agentPulseHex: 0xEBF2FF).opacity(0.048)
    /// Silk 轻浮抬面（审批卡 / 顶部轻横幅，配合左侧 2pt 语义竖线取代整圈硬框）
    static let silkElevatedFill = Color(agentPulseHex: 0xEBF2FF).opacity(0.036)
    /// Scheme A (True Dynamic Island) 纯平哑光微层级底色（零高光、零玻璃描边）
    static let matteTile = Color(agentPulseHex: 0x141518)
    static let matteTileHover = Color(agentPulseHex: 0x1B1D22)
    static let matteTileActive = Color(agentPulseHex: 0x202229)
    static let matteDrawer = Color(agentPulseHex: 0x0E0F12)
    static let matteDock = Color(agentPulseHex: 0x141518)
    static let matteDockFocused = Color(agentPulseHex: 0x181A1F)
    static let mattePillActive = Color(agentPulseHex: 0x272930)
    static let mattePausePill = Color(agentPulseHex: 0x1F2127)
    static let matteTabActive = Color(agentPulseHex: 0x18191D)
    /// Silk 顶栏无框空气滑块胶囊
    static let silkSliderFill = matteTabActive
    /// Silk 外壳极细冷调轻边
    static let silkShellBorder = Color(agentPulseHex: 0xE2EAF8).opacity(0.075)
    /// Silk 深墨底（DAG 节点 / 代码命令块）
    static let silkInk = Color(agentPulseHex: 0x0C0E13)
    /// 素白主按钮上的深墨前景色（统一替代零散的 0x0B0D12 / 0x071018 / 0x0A1018）
    static let darkButtonLabel = Color(agentPulseHex: 0x0B0D12)
    /// 柔和灰绿（用于已验真/已审阅类低干扰提示，替代各文件重复定义）
    static let mutedSage = Color(agentPulseHex: 0x7FA896)
    /// 浮层 / 引导气泡 / Toast 中性暗曜石底
    static let elevatedSurface = Color(agentPulseHex: 0x11141B)
}

/// 全灵动岛统一动效 Token（C · Silk Horizon：轻羽空气缓出，190ms 利落回吸，零拖泥带水）。
enum NotchMotion {
    static let hover: Animation = .easeOut(duration: 0.15)
    static let press: Animation = .spring(response: 0.16, dampingFraction: 0.84)
    static let stateChange: Animation = .spring(response: 0.28, dampingFraction: 0.88)
    static let panelExpand: Animation = .spring(response: 0.40, dampingFraction: 0.86)
    static let panelCollapse: Animation = .spring(response: 0.19, dampingFraction: 0.94)
    static let drawerCollapseFade: Animation = .easeOut(duration: 0.09)
    static let contentResize: Animation = .spring(response: 0.26, dampingFraction: 0.90)
    /// 免打扰入檐退隐：200ms 干脆收进刘海/顶边，零拖泥带水。
    static let dndHide: Animation = .easeIn(duration: 0.20)
    /// 退出免打扰檐下轻落：300ms 轻阻尼弹簧落回原位，与 Silk Horizon 手感一致。
    static let dndWake: Animation = .spring(response: 0.30, dampingFraction: 0.86)
    /// 快捷面板免打扰月亮图标与色彩微反馈。
    static let dndToggleFeedback: Animation = .spring(response: 0.22, dampingFraction: 0.82)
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

    // MARK: - Scheme A (True Dynamic Island · SF Pro .default Tabular Numerals)
    /// 17pt Medium：指标大数字（配合 `.monospacedDigit()` + `.tracking(-0.35)`）
    static let tileFigure = Font.system(size: 17, weight: .medium)
    /// 13pt Regular：指标分母（如 `/5`）
    static let tileDenom = Font.system(size: 13, weight: .regular)
    /// 14.5pt Regular：全宽 12 列主意图 Hero Intent（CoreText 纯黑 OLED 上 Regular 呈现最贴近 Apple 清晰度，避免 PingFang Medium 偏粗）
    static let heroIntent = Font.system(size: 14.5, weight: .regular)
    /// 12.5pt Medium：状态词 / 顶部计时器
    static let statusInline = Font.system(size: 12.5, weight: .medium)
    /// 12.5pt Regular：底部命令输入文本
    static let dockInput = Font.system(size: 12.5, weight: .regular)
    /// 12.5pt Medium：文件改动 +add / -del 等宽数字
    static let tileDelta = Font.system(size: 12.5, weight: .medium)
    /// 12pt Medium：顶栏胶囊标签
    static let tabPillSelected = Font.system(size: 12, weight: .medium)
    static let tabPillIdle = Font.system(size: 12, weight: .medium)
    /// 12pt Mono / Regular：子任务代码角色名与说明
    static let subagentCode = Font.system(size: 12, weight: .medium, design: .monospaced)
    static let subagentDetail = Font.system(size: 12, weight: .regular)
    /// 11.5pt：次级元信息（上下文百分比、本步耗时、子任务状态）
    static let metricMeta = Font.system(size: 11.5, weight: .regular)
    static let metricMetaStrong = Font.system(size: 11.5, weight: .medium)
    /// 11pt Medium：磁贴标题与静谧辅助标签
    static let tileLabel = Font.system(size: 11, weight: .medium)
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
        .task(id: effectiveStyle) {
            var resetTx = Transaction()
            resetTx.disablesAnimations = true
            withTransaction(resetTx) {
                breathing = false
            }
            guard effectiveStyle == .calmBreath || effectiveStyle == .urgentBreath else {
                return
            }
            await Task.yield()
            guard !Task.isCancelled else { return }
            let duration = effectiveStyle == .urgentBreath ? 1.25 : 2.2
            withAnimation(.easeOut(duration: duration).repeatForever(autoreverses: false)) {
                breathing = true
            }
        }
    }

    private func breathingDot(halo: CGFloat) -> some View {
        let isUrgent = effectiveStyle == .urgentBreath
        let staticHaloOpacity = showsCalmStaticHalo ? 0.28 : 0

        return ZStack {
            if effectiveStyle == .still {
                Circle()
                    .stroke(color.opacity(staticHaloOpacity), lineWidth: 1.0)
                    .frame(width: halo * 0.84, height: halo * 0.84)
            } else {
                // C · Silk Horizon 细腻同心呼吸环：纯 1pt 细线外扩消隐（零 blur / 零糊团光晕）
                Circle()
                    .stroke(color, lineWidth: isUrgent ? 1.1 : 1.0)
                    .frame(width: halo, height: halo)
                    .scaleEffect(breathing ? 1.18 : 0.42)
                    .opacity(breathing ? 0.0 : (isUrgent ? 0.68 : 0.52))
                    .id(effectiveStyle)
            }

            Circle()
                .fill(color)
                .frame(width: diameter, height: diameter)
                .scaleEffect(1.0)
        }
    }

    @ViewBuilder
    private func bouncingDot(halo: CGFloat) -> some View {
        if reduceMotion || effectiveStyle != .bounce {
            Circle()
                .fill(color)
                .frame(width: diameter, height: diameter)
        } else {
            TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { context in
                let period = 1.05
                let phase = context.date.timeIntervalSinceReferenceDate
                    .truncatingRemainder(dividingBy: period) / period
                let p = phase < 0 ? phase + 1 : phase

                let ring1 = pulseRingState(for: p, peakOpacity: 0.82)
                let ring2Phase = (p + 0.34).truncatingRemainder(dividingBy: 1.0)
                let ring2 = pulseRingState(for: ring2Phase, peakOpacity: 0.52)

                ZStack {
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
}

/// 两侧渐隐发丝线（C · Silk Horizon：替代整条死硬灰线，视觉重量骤降）。
struct Hairline: View {
    var opacity: Double = 1.0
    var height: CGFloat = 0.75

    var body: some View {
        Rectangle()
            .fill(
                LinearGradient(
                    stops: [
                        .init(color: .clear, location: 0.0),
                        .init(color: PulsePalette.hairline.opacity(opacity), location: 0.12),
                        .init(color: PulsePalette.hairline.opacity(opacity), location: 0.88),
                        .init(color: .clear, location: 1.0),
                    ],
                    startPoint: .leading,
                    endPoint: .trailing
                )
            )
            .frame(height: height)
    }
}
