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
    /// 关注：精致暖琥珀
    static let amber = Color(agentPulseHex: 0xFFB340)
    /// 告警：Apple systemRed dark（利落珊瑚红）
    static let coral = Color(agentPulseHex: 0xFF6961)
    /// 次要强调：Apple systemCyan/Blue dark
    static let sky = Color(agentPulseHex: 0x64D2FF)
    /// 次要强调：Apple systemPurple dark
    static let violet = Color(agentPulseHex: 0xBF5AF2)

    /// 主底色（与物理刘海同色，保证融合）
    static let island = Color.black
    /// 一级可读白字
    static let primaryText = Color.white.opacity(0.95)
    /// 正文（可读性优先，不低于 0.82）
    static let bodyText = Color.white.opacity(0.82)
    /// 次级灰（标签 / 元数据）
    static let secondaryText = Color.white.opacity(0.58)
    /// 小号元数据（8.5–9pt 标签）
    static let metaText = Color.white.opacity(0.46)
    /// 三级灰（时间 / 编号 / 提示）
    static let tertiaryText = Color.white.opacity(0.32)
    /// 1px 细腻描边
    static let hairline = Color.white.opacity(0.085)
    /// 卡片填充（沉稳深曜石层）
    static let cardFill = Color.white.opacity(0.042)
    /// 卡片填充（选中 / 悬停）
    static let cardFillStrong = Color.white.opacity(0.09)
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
    case .watch: return PulsePalette.amber
    case .alert: return PulsePalette.coral
    }
}

func evidenceColor(_ level: EvidenceLevel) -> Color {
    switch level {
    case .verifiedPass: return PulsePalette.emerald
    case .runtimeProbed: return PulsePalette.sky
    case .unverifiedMutation: return PulsePalette.amber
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
    case .watch: return PulsePalette.amber
    case .alert: return PulsePalette.coral
    }
}

// MARK: - 共享原语

/// 静态状态点（连接状态 / 会话红绿灯）。
struct StatusDot: View {
    let color: Color
    var size: CGFloat = 7
    var glowing: Bool = true

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .shadow(color: glowing ? color.opacity(0.65) : .clear, radius: glowing ? 3.5 : 0)
    }
}

/// 呼吸脉搏点（折叠态左耳的主角）。
struct BreathingDot: View {
    let color: Color
    var diameter: CGFloat = 7
    /// 关闭呼吸动效（如「未连接」等静默态）。
    var animated: Bool = true

    @State private var breathing = false

    var body: some View {
        let halo = diameter * 2.1
        ZStack {
            Circle()
                .fill(color.opacity(0.3))
                .frame(width: halo, height: halo)
                .scaleEffect(breathing ? 1.0 : 0.42)
                .opacity(breathing ? 0.18 : 0.85)
            Circle()
                .fill(color)
                .frame(width: diameter, height: diameter)
                .scaleEffect(breathing ? 1.08 : 0.88)
                .shadow(color: color.opacity(0.5), radius: 2.5)
        }
        .frame(width: halo, height: halo)
        .onAppear {
            guard animated else { return }
            withAnimation(.easeInOut(duration: 1.15).repeatForever(autoreverses: true)) {
                breathing = true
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
