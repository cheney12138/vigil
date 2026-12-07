import AppKit
import SwiftUI

// ============================================================================
// AgentLogoView — 官方矢量 Agent 标识 + processing 跳跃动效
//
// 四个品牌，全部用 Path / Shape 手绘（Gemini 优先加载官方 Aurora 图标并带矢量回落），
// 不依赖第三方图形库：
//   1. Pi（https://pi.dev/logo-auto.svg，viewBox 0 0 800 800）
//      三色方块的官方原始坐标逐点 1:1 转录。
//   2. Gemini 四角星芒（viewBox 0 0 192 192）
//      四条凹贝塞尔曲线填充 Aurora 极光渐变。
//   3. Claude 暖陶土星芒（Anthropic 12 瓣有机星芒）
//      12 条圆头渐变射线从紧凑核心辐射，暖陶土渐变填充。
//   4. Codex 六角编结（OpenAI 6 重几何交错玫瑰结）
//      6 枚圆角几何花瓣按 60° 间隔环绕正六边形镂空中心，靛蓝至青色渐变。
//
// 动效：`TimelineView(.animation(paused: !isProcessing))` 逐帧推进。
//   - 空闲时整个时间线暂停 → 0 CPU 消耗；
//   - 2D 矢量标（size < 20）：0.86s 跳跃循环（蓄力下蹲 → 抛物线起跳 → 落地缓冲 → 站立呼吸）；
//   - 3D 硬件手办（size >= 20）：2.4s 刚体微失重悬浮（零形变 + ±1.2° 呼吸侧倾）+ 底座品牌色通电呼吸光盘。
//
// macOS 26 渲染红线：本文件不出现 `.blur(...)` / `.compositingGroup()`，
// 柔光与接地影全部用 RadialGradient / Ellipse，动效只用
// offset / scaleEffect / rotationEffect / opacity。
// ============================================================================

// MARK: - 品牌识别

public enum AgentBrand: Equatable, Sendable {
    case pi
    case gemini
    case claude
    case codex
    case workbuddy
    case dsh
    case copilot

    /// 识别规则（大小写不敏感）：
    /// - gemini / antigravity / agy → Gemini
    /// - claude / anthropic → Claude
    /// - codex / openai → Codex
    /// - workbuddy / codebuddy / work-buddy → WorkBuddy
    /// - dsh / deepseek / deepseek-harness / deepseek_harness → DeepSeek Harness
    /// - copilot / github-copilot / github_copilot / gh-copilot → Copilot
    /// - 其余全部回落 Pi
    public init(agentType: String) {
        let lowered = agentType.lowercased()
        if lowered.contains("gemini") || lowered.contains("antigravity") || lowered.contains("agy") {
            self = .gemini
        } else if lowered.contains("claude") || lowered.contains("anthropic") {
            self = .claude
        } else if lowered.contains("codex") || lowered.contains("openai") {
            self = .codex
        } else if lowered.contains("workbuddy") || lowered.contains("codebuddy") || lowered.contains("work-buddy") {
            self = .workbuddy
        } else if lowered.contains("dsh")
            || lowered.contains("deepseek")
            || lowered.contains("deepseek-harness")
            || lowered.contains("deepseek_harness") {
            self = .dsh
        } else if lowered.contains("copilot")
            || lowered.contains("github-copilot")
            || lowered.contains("github_copilot")
            || lowered.contains("gh-copilot") {
            self = .copilot
        } else {
            self = .pi
        }
    }

    /// 展示名：已知品牌用官方写法，未知 agent 保留原始标识（不冒充别的品牌）。
    public static func displayName(for agentType: String) -> String {
        let trimmed = agentType.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Pi" }
        switch AgentBrand(agentType: trimmed) {
        case .gemini:
            return "Gemini"
        case .claude:
            return "Claude"
        case .codex:
            return "Codex"
        case .workbuddy:
            return "WorkBuddy"
        case .dsh:
            return "DeepSeek Harness"
        case .copilot:
            return "Copilot"
        case .pi:
            let lowered = trimmed.lowercased()
            if lowered.contains("pi") && lowered.count <= 4 {
                return "Pi"
            }
            return trimmed.prefix(1).uppercased() + trimmed.dropFirst()
        }
    }

    /// 极简降噪圆点使用的品牌特征色。
    public var accentColor: Color {
        switch self {
        case .gemini: return AgentLogoPalette.auroraSky
        case .claude: return AgentLogoPalette.claudeCore
        case .codex: return AgentLogoPalette.codexIce
        case .pi: return AgentLogoPalette.piCoral
        case .workbuddy: return AgentLogoPalette.workbuddyMint
        case .dsh: return AgentLogoPalette.deepseekBlue
        case .copilot: return AgentLogoPalette.copilotElectricBlue
        }
    }
}

// MARK: - 官方配色

private enum AgentLogoPalette {
    /// Pi 官方珊瑚红
    static let piCoral = Color(agentPulseHex: 0xF09082)
    /// Pi 官方湖海蓝
    static let piOcean = Color(agentPulseHex: 0x4D9ABF)
    /// Pi 官方暖金黄
    static let piGold = Color(agentPulseHex: 0xF1BE58)

    /// Gemini Aurora 渐变三站
    static let auroraBlue = Color(agentPulseHex: 0x3186FF)
    static let auroraSky = Color(agentPulseHex: 0x4C96FF)
    static let auroraViolet = Color(agentPulseHex: 0x8B5CF6)
    /// Aurora 左上柔白高光（用 RadialGradient 叠加，零 blur）
    static let auroraHighlight = Color(agentPulseHex: 0xE7F1FF)

    /// Claude 官方暖陶土色阶（与 claude_logo.png 保持一致）
    static let claudeCore = Color(agentPulseHex: 0xE28B6A)
    static let claudeHighlight = Color(agentPulseHex: 0xF0A98E)
    static let claudeDeep = Color(agentPulseHex: 0xC96F4E)

    /// Codex 暗色模式冰银-白高光与几何渐变
    static let codexIce = Color(agentPulseHex: 0xDCE6F5)
    static let codexIndigo = Color(agentPulseHex: 0x6E7BFF)
    static let codexCyan = Color(agentPulseHex: 0x22D3EE)
    static let codexHighlight = Color(agentPulseHex: 0xA5F3FC)

    /// WorkBuddy 官方薄荷翡翠色阶
    static let workbuddyMint = Color(agentPulseHex: 0x59DFC1)
    static let workbuddyHighlight = Color(agentPulseHex: 0x8EF0DA)
    static let workbuddyDeep = Color(agentPulseHex: 0x2AB899)

    /// DeepSeek Harness 品牌钴蓝色阶 (#4D6BFE)
    static let deepseekBlue = Color(red: 0.30, green: 0.42, blue: 1.00)
    static let deepseekHighlight = Color(agentPulseHex: 0x7D95FF)
    static let deepseekDeep = Color(agentPulseHex: 0x2F4CE0)

    /// GitHub Copilot 品牌蓝紫电光色阶 (#6E8BFF)
    static let copilotElectricBlue = Color(agentPulseHex: 0x6E8BFF)
    static let copilotHighlight = Color(agentPulseHex: 0x9CB2FF)
    static let copilotDeep = Color(agentPulseHex: 0x4F68E8)
}

// MARK: - Pi 矢量（官方 800×800 坐标）

/// 官方三色块之一。坐标沿用 pi.dev/logo-auto.svg 的原始数值，不做任何手工修正。
private struct PiLogoShape: Shape {
    enum Part {
        case coral
        case ocean
        case gold
    }

    let part: Part

    /// 官方绘制包围盒（三色块合并后的 x / y 范围）。
    private static let boxMin: CGFloat = 165.29
    private static let boxMax: CGFloat = 634.72
    private static let boxSpan: CGFloat = 469.43

    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width, rect.height) / Self.boxSpan
        let originX = rect.midX - Self.boxSpan * scale / 2
        let originY = rect.midY - Self.boxSpan * scale / 2

        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(
                x: originX + (x - Self.boxMin) * scale,
                y: originY + (y - Self.boxMin) * scale
            )
        }

        var path = Path()
        switch part {
        case .coral:
            // M165.29 165.29 H517.36 V400 H400 V282.65 H165.29 Z
            path.move(to: point(165.29, 165.29))
            path.addLine(to: point(517.36, 165.29))
            path.addLine(to: point(517.36, 400))
            path.addLine(to: point(400, 400))
            path.addLine(to: point(400, 282.65))
            path.addLine(to: point(165.29, 282.65))
            path.closeSubpath()

        case .ocean:
            // M165.29 282.65 H282.65 V400 H400 V517.36 H282.65 V634.72 H165.29 Z
            path.move(to: point(165.29, 282.65))
            path.addLine(to: point(282.65, 282.65))
            path.addLine(to: point(282.65, 400))
            path.addLine(to: point(400, 400))
            path.addLine(to: point(400, 517.36))
            path.addLine(to: point(282.65, 517.36))
            path.addLine(to: point(282.65, 634.72))
            path.addLine(to: point(165.29, 634.72))
            path.closeSubpath()

        case .gold:
            // M517.36 400 H634.72 V634.72 H517.36 Z
            path.move(to: point(517.36, 400))
            path.addLine(to: point(634.72, 400))
            path.addLine(to: point(634.72, 634.72))
            path.addLine(to: point(517.36, 634.72))
            path.closeSubpath()
        }
        return path
    }
}

// MARK: - Gemini 四角星芒（官方 192×192 坐标）

private struct GeminiSparkleShape: Shape {
    /// 官方 viewBox 中心
    private static let center: CGFloat = 96
    /// 星芒等效半径（顶点落在 8 / 184）
    private static let radius: CGFloat = 88
    /// 视觉直径：外接圆 176，留 2% 边距不顶到 frame 边缘
    private static let visualSpan: CGFloat = 180
    /// 正圆贝塞尔控制柄系数
    private static let handleK: CGFloat = 0.5523

    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width, rect.height) / Self.visualSpan
        let cx = rect.midX
        let cy = rect.midY
        let r = Self.radius * scale
        let h = r * Self.handleK

        var path = Path()
        // 顶点：正上方 (96,8)
        path.move(to: CGPoint(x: cx, y: cy - r))
        // 右上：经 (184,96)
        path.addCurve(
            to: CGPoint(x: cx + r, y: cy),
            control1: CGPoint(x: cx, y: cy - r + h),
            control2: CGPoint(x: cx + r - h, y: cy)
        )
        // 右下：经 (96,184)
        path.addCurve(
            to: CGPoint(x: cx, y: cy + r),
            control1: CGPoint(x: cx + r - h, y: cy),
            control2: CGPoint(x: cx, y: cy + r - h)
        )
        // 左下：经 (8,96)
        path.addCurve(
            to: CGPoint(x: cx - r, y: cy),
            control1: CGPoint(x: cx, y: cy + r - h),
            control2: CGPoint(x: cx - r + h, y: cy)
        )
        // 回到顶点，闭合
        path.addCurve(
            to: CGPoint(x: cx, y: cy - r),
            control1: CGPoint(x: cx - r + h, y: cy),
            control2: CGPoint(x: cx, y: cy - r + h)
        )
        path.closeSubpath()
        return path
    }
}

// MARK: - Claude 暖陶土星芒（12 瓣有机圆头射线）

private struct ClaudeSunburstShape: Shape {
    /// 12 条射线的相对长度与微调角（复刻 Anthropic Spark 的有机呼吸感，在 12pt..28pt 仍保持醒目轮廓）。
    private static let rays: [(angleDeg: Double, lengthFactor: CGFloat)] = [
        (-90, 1.00),
        (-59, 0.85),
        (-31, 0.98),
        (2, 0.86),
        (31, 0.97),
        (61, 0.84),
        (90, 1.00),
        (121, 0.85),
        (149, 0.97),
        (182, 0.86),
        (211, 0.98),
        (241, 0.84),
    ]

    func path(in rect: CGRect) -> Path {
        let rMax = min(rect.width, rect.height) * 0.46
        let cx = rect.midX
        let cy = rect.midY
        let hubRadius = rMax * 0.29
        let baseHalfWidth = rMax * 0.112
        let tipRadius = rMax * 0.082

        var path = Path()
        // 紧凑中心核，避免小尺寸下中心发虚
        path.addEllipse(in: CGRect(
            x: cx - hubRadius,
            y: cy - hubRadius,
            width: hubRadius * 2,
            height: hubRadius * 2
        ))

        let baseStart = hubRadius * 0.55
        for ray in Self.rays {
            let theta = CGFloat(ray.angleDeg * .pi / 180.0)
            let cosT = cos(theta)
            let sinT = sin(theta)
            let perpX = -sinT
            let perpY = cosT

            let tipDistance = max(baseStart + tipRadius * 2, rMax * ray.lengthFactor - tipRadius)
            let tipCenter = CGPoint(x: cx + cosT * tipDistance, y: cy + sinT * tipDistance)
            let baseCenter = CGPoint(x: cx + cosT * baseStart, y: cy + sinT * baseStart)

            let b1 = CGPoint(x: baseCenter.x + perpX * baseHalfWidth, y: baseCenter.y + perpY * baseHalfWidth)
            let b2 = CGPoint(x: baseCenter.x - perpX * baseHalfWidth, y: baseCenter.y - perpY * baseHalfWidth)
            let t1 = CGPoint(x: tipCenter.x + perpX * tipRadius, y: tipCenter.y + perpY * tipRadius)
            let t2 = CGPoint(x: tipCenter.x - perpX * tipRadius, y: tipCenter.y - perpY * tipRadius)

            path.move(to: b1)
            path.addLine(to: t1)
            path.addArc(
                center: tipCenter,
                radius: tipRadius,
                startAngle: Angle(radians: Double(theta) + .pi / 2),
                endAngle: Angle(radians: Double(theta) - .pi / 2),
                clockwise: true
            )
            path.addLine(to: t2)
            path.addLine(to: b2)
            path.closeSubpath()
        }
        return path
    }
}

// MARK: - Codex 六角编结（6 重几何花瓣 + 中心正六边形镂空）

private struct CodexHexKnotShape: Shape {
    func path(in rect: CGRect) -> Path {
        let rMax = min(rect.width, rect.height) * 0.46
        let cx = rect.midX
        let cy = rect.midY

        var path = Path()

        // 6 枚交错圆角几何花瓣环绕中心：每枚花瓣向外偏置并以 60° 步进旋转，
        // 形成精密的 6 重螺旋编结外轮廓，小至 14pt 依然边界锐利。
        let lobeDistance = rMax * 0.56
        let lobeWidth = rMax * 0.48
        let lobeHeight = rMax * 0.62
        let corner = min(lobeWidth, lobeHeight) * 0.44

        for index in 0..<6 {
            let angle = CGFloat(index) * (.pi / 3.0)
            let tangentTilt = angle + (.pi / 6.0)
            let lobeCenter = CGPoint(
                x: cx + cos(angle) * lobeDistance,
                y: cy + sin(angle) * lobeDistance
            )
            let localRect = CGRect(
                x: -lobeWidth / 2,
                y: -lobeHeight / 2,
                width: lobeWidth,
                height: lobeHeight
            )
            var lobe = Path(roundedRect: localRect, cornerRadius: corner)
            let transform = CGAffineTransform.identity
                .translatedBy(x: lobeCenter.x, y: lobeCenter.y)
                .rotated(by: tangentTilt)
            lobe = lobe.applying(transform)
            path.addPath(lobe)
        }

        // 中心正六边形镂空（配合 FillStyle(eoFill: true) 使用）
        let innerHexRadius = rMax * 0.36
        var hex = Path()
        for vertex in 0..<6 {
            let theta = CGFloat(vertex) * (.pi / 3.0) - (.pi / 6.0)
            let pt = CGPoint(
                x: cx + cos(theta) * innerHexRadius,
                y: cy + sin(theta) * innerHexRadius
            )
            if vertex == 0 {
                hex.move(to: pt)
            } else {
                hex.addLine(to: pt)
            }
        }
        hex.closeSubpath()
        path.addPath(hex)

        return path
    }
}

// MARK: - WorkBuddy 薄荷翡翠几何兜底标识

private struct WorkBuddySparkShape: Shape {
    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let inset = side * 0.10
        let frame = CGRect(
            x: rect.midX - side / 2 + inset,
            y: rect.midY - side / 2 + inset,
            width: side - inset * 2,
            height: side - inset * 2
        )
        var path = Path()
        let outer = Path(roundedRect: frame, cornerRadius: frame.width * 0.28)
        path.addPath(outer)

        let innerInset = frame.width * 0.28
        let innerRect = frame.insetBy(dx: innerInset, dy: innerInset)
        let inner = Path(roundedRect: innerRect, cornerRadius: innerRect.width * 0.35)
        path.addPath(inner)
        return path
    }
}

// MARK: - DeepSeek Harness 小蓝鲸矢量（< 20pt 紧凑徽标）

private struct DshWhaleShape: Shape {
    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let inset = side * 0.08
        let box = CGRect(
            x: rect.midX - side / 2 + inset,
            y: rect.midY - side / 2 + inset,
            width: side - inset * 2,
            height: side - inset * 2
        )

        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: box.minX + x * box.width, y: box.minY + y * box.height)
        }

        var path = Path()
        // 圆润鲸鱼主体 + 翘起分叉尾鳍
        path.move(to: pt(0.08, 0.58))
        path.addCurve(
            to: pt(0.42, 0.23),
            control1: pt(0.06, 0.31),
            control2: pt(0.22, 0.21)
        )
        path.addCurve(
            to: pt(0.74, 0.48),
            control1: pt(0.58, 0.24),
            control2: pt(0.67, 0.44)
        )
        path.addCurve(
            to: pt(0.90, 0.21),
            control1: pt(0.77, 0.34),
            control2: pt(0.83, 0.21)
        )
        path.addCurve(
            to: pt(0.83, 0.43),
            control1: pt(0.91, 0.31),
            control2: pt(0.87, 0.39)
        )
        path.addCurve(
            to: pt(0.92, 0.59),
            control1: pt(0.89, 0.44),
            control2: pt(0.94, 0.51)
        )
        path.addCurve(
            to: pt(0.70, 0.62),
            control1: pt(0.84, 0.60),
            control2: pt(0.77, 0.56)
        )
        path.addCurve(
            to: pt(0.08, 0.58),
            control1: pt(0.57, 0.80),
            control2: pt(0.20, 0.82)
        )
        path.closeSubpath()

        // 镂空眼睛圆点（配合 eoFill: true）
        let eyeRadius = box.width * 0.058
        let eyeCenter = pt(0.24, 0.48)
        path.addEllipse(in: CGRect(
            x: eyeCenter.x - eyeRadius,
            y: eyeCenter.y - eyeRadius,
            width: eyeRadius * 2,
            height: eyeRadius * 2
        ))

        return path
    }
}

// MARK: - 动效姿态

/// 单帧姿态。`lift` 为正表示向上位移（pt）。
struct LogoPose: Equatable {
    var scaleX: CGFloat = 1
    var scaleY: CGFloat = 1
    var lift: CGFloat = 0
    var rotation: Double = 0
    /// 0 = 双脚沾地，1 = 抛物线最高点（接地影据此收窄淡出）。
    var airborne: CGFloat = 0
    /// 3D 手办底座呼吸脉冲（0.55 ... 1.0；非活跃或 2D 图标为 0）。
    var energyPulse: Double = 0
}

// MARK: - AgentLogoView

public struct AgentLogoView: View {
    public let agentType: String
    public let isProcessing: Bool
    public var size: CGFloat = 15
    public var isVisible: Bool = true

    public static let mascotSizeThreshold: CGFloat = 20

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    @AppStorage(VigilPreferenceKeys.claudeMascotVariant)
    private var claudeVariantRaw: String = ClaudeMascotVariant.auto.rawValue
    @AppStorage(VigilPreferenceKeys.piMascotVariant)
    private var piVariantRaw: String = PiMascotVariant.triColor.rawValue
    @AppStorage(VigilPreferenceKeys.dshMascotVariant)
    private var dshVariantRaw: String = DshMascotVariant.whale.rawValue
    @AppStorage(VigilPreferenceKeys.copilotMascotVariant)
    private var copilotVariantRaw: String = CopilotMascotVariant.auto.rawValue

    public init(agentType: String, isProcessing: Bool, size: CGFloat = 15, isVisible: Bool = true) {
        self.agentType = agentType
        self.isProcessing = isProcessing
        self.size = size
        self.isVisible = isVisible
    }

    public static func shouldAnimate(
        isProcessing: Bool,
        isVisible: Bool = true,
        drawerVisible: Bool = true,
        reduceMotion: Bool
    ) -> Bool {
        isProcessing && isVisible && drawerVisible && !reduceMotion
    }

    /// 2D 图标弹跳周期：0.86s 一个完整循环
    private static let period: Double = 0.86
    /// 3D 硬件手办性格化律动周期（按品牌区分节奏，兼顾 120Hz 丝滑与情绪价值）
    private static func mascotPeriod(for brand: AgentBrand) -> Double {
        switch brand {
        case .gemini:
            return 1.55
        case .codex:
            return 1.70
        case .dsh:
            return 1.48
        case .copilot:
            return 1.42
        case .claude, .pi, .workbuddy:
            return 1.28
        }
    }
    /// 所有实例共享节拍原点：同屏多个 Logo 不会各跳各的。
    private static let epoch = Date(timeIntervalSinceReferenceDate: 0)

    private var brand: AgentBrand { AgentBrand(agentType: agentType) }
    private var claudeVariant: ClaudeMascotVariant {
        ClaudeMascotVariant(rawValue: claudeVariantRaw) ?? .auto
    }
    private var piVariant: PiMascotVariant {
        PiMascotVariant(rawValue: piVariantRaw) ?? .triColor
    }
    private var dshVariant: DshMascotVariant {
        DshMascotVariant(rawValue: dshVariantRaw) ?? .whale
    }
    private var copilotVariant: CopilotMascotVariant {
        CopilotMascotVariant(rawValue: copilotVariantRaw) ?? .auto
    }

    public static func shouldUseMascot(forSize size: CGFloat) -> Bool {
        size >= mascotSizeThreshold
    }

    public static func mascotResourceName(
        for brand: AgentBrand,
        isProcessing: Bool,
        claudeVariant: ClaudeMascotVariant,
        piVariant: PiMascotVariant,
        dshVariant: DshMascotVariant = .whale,
        copilotVariant: CopilotMascotVariant = .auto
    ) -> String {
        switch brand {
        case .gemini:
            return "agent_mascot_antigravity"
        case .claude:
            switch claudeVariant {
            case .auto:
                return isProcessing ? "agent_mascot_claude-code_lamp" : "agent_mascot_claude-code"
            case .classic:
                return "agent_mascot_claude-code"
            case .lamp:
                return "agent_mascot_claude-code_lamp"
            }
        case .codex:
            return "agent_mascot_codex"
        case .pi:
            switch piVariant {
            case .triColor:
                return "agent_mascot_pi"
            case .monochrome:
                return "agent_mascot_pi_mono"
            }
        case .workbuddy:
            return "agent_mascot_workbuddy"
        case .dsh:
            switch dshVariant {
            case .whale:
                return "agent_mascot_dsh"
            case .whaleGirl:
                return "agent_mascot_dsh_girl"
            }
        case .copilot:
            switch copilotVariant {
            case .auto:
                return isProcessing ? "agent_mascot_copilot_hover" : "agent_mascot_copilot"
            case .classic:
                return "agent_mascot_copilot"
            case .hover:
                return "agent_mascot_copilot_hover"
            }
        }
    }

    // 布局盒高度严格等于图标自身 `size`，让静止态视觉中心与同排状态灯/文字 0px 严丝合缝对齐；
    // 跳跃时的上移（小尺寸最大 0.30 * size，3D 手办位克制为 0.16 * size）直接利用父容器留白溢出渲染，不拉高自身占位导致整体下沉。
    private var canvasWidth: CGFloat { size * 1.15 }
    private var canvasHeight: CGFloat { size }

    public var body: some View {
        let shouldAnimate = Self.shouldAnimate(
            isProcessing: isProcessing,
            isVisible: isVisible,
            drawerVisible: drawerVisible,
            reduceMotion: reduceMotion
        )
        // 使用原生 `.animation(paused:)` 自动对齐 60Hz / ProMotion 120Hz VSync，消除节流微抖与低帧感。
        // 收起态或减动效模式下彻底暂停 TimelineView，避免后台 120Hz 空转。
        TimelineView(.animation(paused: !shouldAnimate)) { context in
            let pose = Self.pose(at: context.date, processing: shouldAnimate, brand: brand, size: size)

            ZStack(alignment: .center) {
                if shouldAnimate {
                    if Self.shouldUseMascot(forSize: size) {
                        mascotEnergyBase(pose: pose)
                            .offset(y: size * 0.44)
                    } else {
                        groundShadow(pose: pose)
                            .offset(y: size * 0.54)
                    }
                }

                mark
                    .frame(width: size, height: size)
                    .scaleEffect(x: pose.scaleX, y: pose.scaleY, anchor: .bottom)
                    .rotationEffect(.degrees(pose.rotation), anchor: Self.shouldUseMascot(forSize: size) ? .center : .bottom)
                    .offset(y: -pose.lift)
            }
            .frame(width: canvasWidth, height: canvasHeight, alignment: .center)
        }
        .frame(width: canvasWidth, height: canvasHeight, alignment: .center)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }

    // MARK: 官方 PNG 图像缓存（Bundle.main + 开发直跑 Resources 兜底）

    private static func loadBundledLogoImage(named name: String) -> NSImage? {
        if let url = Bundle.main.url(forResource: name, withExtension: "png"),
           let image = NSImage(contentsOf: url) {
            return image
        }
        // swift run / swift test 开发直跑（未打 .app bundle）兜底读取仓库内 Resources 目录
        let sourceURL = URL(fileURLWithPath: #filePath)
        let devURL = sourceURL
            .deletingLastPathComponent() // Views
            .deletingLastPathComponent() // AgentPulseNotch
            .deletingLastPathComponent() // Sources
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Resources/\(name).png")
        return NSImage(contentsOf: devURL)
    }

    private static let geminiAuroraImage: NSImage? = loadBundledLogoImage(named: "gemini_aurora")
    private static let claudeLogoImage: NSImage? = loadBundledLogoImage(named: "claude_logo")
    private static let codexLogoImage: NSImage? = loadBundledLogoImage(named: "codex_logo")
    private static let workbuddyLogoImage: NSImage? = loadBundledLogoImage(named: "workbuddy_logo")
    private static let dshLogoImage: NSImage? = loadBundledLogoImage(named: "dsh_logo")
    private static let copilotLogoImage: NSImage? = loadBundledLogoImage(named: "copilot_logo")

    private static let mascotImageCache: [String: NSImage] = {
        let resourceNames = [
            "agent_mascot_antigravity",
            "agent_mascot_claude-code",
            "agent_mascot_claude-code_lamp",
            "agent_mascot_codex",
            "agent_mascot_copilot",
            "agent_mascot_copilot_hover",
            "agent_mascot_dsh",
            "agent_mascot_dsh_girl",
            "agent_mascot_pi",
            "agent_mascot_pi_mono",
            "agent_mascot_workbuddy",
        ]
        var cache: [String: NSImage] = [:]
        for name in resourceNames {
            if let image = loadBundledLogoImage(named: name) {
                cache[name] = image
            }
        }
        return cache
    }()

    public static func bundledMascotImage(named name: String) -> NSImage? {
        mascotImageCache[name]
    }

    // MARK: 品牌官方图像 / 3D 手办 / 矢量兜底

    @ViewBuilder
    private var mark: some View {
        let mascotName = Self.mascotResourceName(
            for: brand,
            isProcessing: isProcessing,
            claudeVariant: claudeVariant,
            piVariant: piVariant,
            dshVariant: dshVariant,
            copilotVariant: copilotVariant
        )
        if Self.shouldUseMascot(forSize: size),
           let mascotImage = Self.bundledMascotImage(named: mascotName) {
            Image(nsImage: mascotImage)
                .resizable()
                .interpolation(.high)
                .antialiased(true)
                .aspectRatio(contentMode: .fit)
        } else {
            compactMark
        }
    }

    @ViewBuilder
    private var compactMark: some View {
        switch brand {
        case .pi:
            ZStack {
                PiLogoShape(part: .coral).fill(AgentLogoPalette.piCoral)
                PiLogoShape(part: .ocean).fill(AgentLogoPalette.piOcean)
                PiLogoShape(part: .gold).fill(AgentLogoPalette.piGold)
            }

        case .gemini:
            if let image = Self.geminiAuroraImage {
                Image(nsImage: image)
                    .resizable()
                    .interpolation(.high)
                    .antialiased(true)
                    .aspectRatio(contentMode: .fit)
            } else {
                let sparkle = GeminiSparkleShape()
                sparkle.fill(
                    LinearGradient(
                        stops: [
                            .init(color: AgentLogoPalette.auroraBlue, location: 0.0),
                            .init(color: AgentLogoPalette.auroraSky, location: 0.46),
                            .init(color: AgentLogoPalette.auroraViolet, location: 0.88),
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
            }

        case .claude:
            ZStack {
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [
                                AgentLogoPalette.claudeCore.opacity(0.20),
                                AgentLogoPalette.claudeCore.opacity(0.05),
                                Color.clear,
                            ],
                            center: .center,
                            startRadius: 0,
                            endRadius: size * 0.54
                        )
                    )
                if let image = Self.claudeLogoImage {
                    Image(nsImage: image)
                        .resizable()
                        .interpolation(.high)
                        .antialiased(true)
                        .aspectRatio(contentMode: .fit)
                        .padding(size * 0.04)
                } else {
                    ClaudeSunburstShape()
                        .fill(
                            LinearGradient(
                                stops: [
                                    .init(color: AgentLogoPalette.claudeHighlight, location: 0.0),
                                    .init(color: AgentLogoPalette.claudeCore, location: 0.52),
                                    .init(color: AgentLogoPalette.claudeDeep, location: 1.0),
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                }
            }

        case .codex:
            ZStack {
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [
                                AgentLogoPalette.codexIce.opacity(0.16),
                                AgentLogoPalette.codexCyan.opacity(0.05),
                                Color.clear,
                            ],
                            center: .center,
                            startRadius: 0,
                            endRadius: size * 0.54
                        )
                    )
                if let image = Self.codexLogoImage {
                    Image(nsImage: image)
                        .resizable()
                        .interpolation(.high)
                        .antialiased(true)
                        .aspectRatio(contentMode: .fit)
                } else {
                    CodexHexKnotShape()
                        .fill(
                            LinearGradient(
                                stops: [
                                    .init(color: AgentLogoPalette.codexHighlight, location: 0.0),
                                    .init(color: AgentLogoPalette.codexCyan, location: 0.42),
                                    .init(color: AgentLogoPalette.codexIndigo, location: 1.0),
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            ),
                            style: FillStyle(eoFill: true)
                        )
                }
            }

        case .workbuddy:
            ZStack {
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [
                                AgentLogoPalette.workbuddyMint.opacity(0.18),
                                AgentLogoPalette.workbuddyMint.opacity(0.05),
                                Color.clear,
                            ],
                            center: .center,
                            startRadius: 0,
                            endRadius: size * 0.54
                        )
                    )
                if let image = Self.workbuddyLogoImage {
                    Image(nsImage: image)
                        .resizable()
                        .interpolation(.high)
                        .antialiased(true)
                        .aspectRatio(contentMode: .fit)
                        .padding(size * 0.04)
                } else {
                    WorkBuddySparkShape()
                        .fill(
                            LinearGradient(
                                stops: [
                                    .init(color: AgentLogoPalette.workbuddyHighlight, location: 0.0),
                                    .init(color: AgentLogoPalette.workbuddyMint, location: 0.52),
                                    .init(color: AgentLogoPalette.workbuddyDeep, location: 1.0),
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            ),
                            style: FillStyle(eoFill: true)
                        )
                }
            }

        case .dsh:
            ZStack {
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [
                                AgentLogoPalette.deepseekBlue.opacity(0.20),
                                AgentLogoPalette.deepseekBlue.opacity(0.05),
                                Color.clear,
                            ],
                            center: .center,
                            startRadius: 0,
                            endRadius: size * 0.54
                        )
                    )
                if let image = Self.dshLogoImage {
                    Image(nsImage: image)
                        .resizable()
                        .interpolation(.high)
                        .antialiased(true)
                        .aspectRatio(contentMode: .fit)
                        .padding(size * 0.04)
                } else {
                    DshWhaleShape()
                        .fill(
                            LinearGradient(
                                stops: [
                                    .init(color: AgentLogoPalette.deepseekHighlight, location: 0.0),
                                    .init(color: AgentLogoPalette.deepseekBlue, location: 0.50),
                                    .init(color: AgentLogoPalette.deepseekDeep, location: 1.0),
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            ),
                            style: FillStyle(eoFill: true)
                        )
                }
            }

        case .copilot:
            ZStack {
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [
                                AgentLogoPalette.copilotElectricBlue.opacity(0.20),
                                AgentLogoPalette.copilotElectricBlue.opacity(0.05),
                                Color.clear,
                            ],
                            center: .center,
                            startRadius: 0,
                            endRadius: size * 0.54
                        )
                    )
                if let image = Self.copilotLogoImage {
                    Image(nsImage: image)
                        .resizable()
                        .interpolation(.high)
                        .antialiased(true)
                        .aspectRatio(contentMode: .fit)
                        .padding(size * 0.04)
                } else {
                    Image(systemName: "airplane")
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .foregroundStyle(
                            LinearGradient(
                                stops: [
                                    .init(color: AgentLogoPalette.copilotHighlight, location: 0.0),
                                    .init(color: AgentLogoPalette.copilotElectricBlue, location: 0.52),
                                    .init(color: AgentLogoPalette.copilotDeep, location: 1.0),
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .padding(size * 0.14)
                }
            }
        }
    }

    // MARK: 底座能量光盘与接地微影（零 blur）

    private func mascotEnergyBase(pose: LogoPose) -> some View {
        let pulse = min(max(pose.energyPulse, 0.45), 1.0)
        let airborne = min(max(pose.airborne, 0), 1)
        let discWidth = max(1, size * 0.84)
        let discHeight = max(1, size * 0.20)
        let discScale = 0.88 + 0.20 * CGFloat(pulse)
        let shadowWidth = max(1, size * 0.58)
        let shadowHeight = max(1, size * 0.12)
        let shadowScale = 1.0 - 0.28 * airborne
        let shadowOpacity = 1.0 - 0.45 * Double(airborne)

        return ZStack {
            Ellipse()
                .fill(
                    RadialGradient(
                        colors: [
                            brand.accentColor.opacity(0.58 * pulse),
                            brand.accentColor.opacity(0.20 * pulse),
                            Color.clear,
                        ],
                        center: .center,
                        startRadius: 0,
                        endRadius: discWidth * 0.5
                    )
                )
                .frame(width: discWidth, height: discHeight)
                .scaleEffect(x: discScale, y: 0.92 + 0.14 * CGFloat(pulse))

            Ellipse()
                .fill(
                    RadialGradient(
                        colors: [
                            Color.black.opacity(0.32),
                            Color.black.opacity(0.10),
                            Color.clear,
                        ],
                        center: .center,
                        startRadius: 0,
                        endRadius: shadowWidth * 0.5
                    )
                )
                .frame(width: shadowWidth, height: shadowHeight)
                .scaleEffect(x: shadowScale, y: 1.0 - 0.15 * airborne)
                .opacity(shadowOpacity)
        }
    }

    private func groundShadow(pose: LogoPose) -> some View {
        let airborne = min(max(pose.airborne, 0), 1)
        let baseWidth = max(1, size * 0.60)
        let baseHeight = max(1, size * 0.13)
        let scaleX = 1 - 0.44 * airborne
        let scaleY = 1 - 0.18 * airborne
        let opacity = 1 - 0.70 * airborne

        return Ellipse()
            .fill(
                RadialGradient(
                    colors: [
                        Color.black.opacity(0.46),
                        Color.black.opacity(0.46 * 0.35),
                        Color.black.opacity(0),
                    ],
                    center: .center,
                    startRadius: 0,
                    endRadius: baseWidth * 0.5
                )
            )
            .frame(width: baseWidth, height: baseHeight)
            .scaleEffect(x: scaleX, y: scaleY)
            .opacity(opacity)
    }

    // MARK: 关键帧

    static func pose(at date: Date, processing: Bool, brand: AgentBrand, size: CGFloat) -> LogoPose {
        guard processing else { return LogoPose() }
        let elapsed = date.timeIntervalSince(epoch)
        guard elapsed.isFinite else { return LogoPose() }
        let activePeriod = shouldUseMascot(forSize: size) ? mascotPeriod(for: brand) : period
        var phase = elapsed.truncatingRemainder(dividingBy: activePeriod) / activePeriod
        if phase < 0 { phase += 1 }
        return pose(forPhase: CGFloat(phase), brand: brand, size: size)
    }

    /// 相位 → 姿态。
    /// - 3D 手办（size >= 20）：严格刚体零形变（`scaleX/Y = 1`），按品牌呈现高情绪价值 120Hz 性格化律动：
    ///   - Antigravity（`.gemini`）：宽幅反重力失重巡航漂浮 + 御风微摆；
    ///   - Codex（`.codex`）：万花筒机械陀螺往复精密微旋 + 轻盈悬浮；
    ///   - Claude / Pi / WorkBuddy：欢快双拍左右俏皮摇摆小踏步 + 底座呼吸光盘。
    /// - 2D 矢量标（size < 20）：0.86s 四段跳跃（蓄力微蹲 / 抛物线起跳 / 落地缓冲 / 站立呼吸）。
    static func pose(forPhase phase: CGFloat, brand: AgentBrand, size: CGFloat) -> LogoPose {
        let p = min(max(phase, 0), 0.9999)
        if shouldUseMascot(forSize: size) {
            let theta = 2.0 * Double.pi * Double(p)
            switch brand {
            case .gemini:
                // 反重力失重巡航：宽幅平滑漂浮（最小 4.2pt 起步保证小尺寸无子像素卡顿）+ 轻盈左右御风摇摆
                let u = 0.5 - 0.5 * cos(theta)
                let maxLift = max(4.2, min(10.0, size * 0.16))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(u),
                    rotation: 5.5 * sin(theta),
                    airborne: CGFloat(u),
                    energyPulse: 0.48 + 0.52 * u
                )
            case .codex:
                // 万花筒精密陀螺核：丝滑往复微旋（±12°）+ 稳定悬浮
                let u = 0.5 - 0.5 * cos(theta)
                let maxLift = max(3.6, min(8.0, size * 0.12))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(u),
                    rotation: 12.0 * sin(theta),
                    airborne: CGFloat(u),
                    energyPulse: 0.50 + 0.50 * abs(sin(theta))
                )
            case .dsh:
                // DeepSeek 深海小蓝鲸：优雅活泼的深海轻游微浮（严格刚体，>= 3.8pt 起伏 + 柔顺左右摆尾倾角 ±6.5°）
                let u = 0.5 - 0.5 * cos(theta)
                let maxLift = max(4.0, min(9.0, size * 0.145))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(u),
                    rotation: 6.5 * sin(theta),
                    airborne: CGFloat(u),
                    energyPulse: 0.48 + 0.52 * u
                )
            case .copilot:
                // GitHub Copilot：轻盈高空悬停 + 喷口推进微仰侧倾（刚体零形变）
                let u = 0.5 - 0.5 * cos(theta)
                let maxLift = max(4.2, min(9.6, size * 0.155))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(u),
                    rotation: 6.0 * sin(theta),
                    airborne: CGFloat(u),
                    energyPulse: 0.50 + 0.50 * u
                )
            case .claude, .pi, .workbuddy:
                // 桌面伙伴手办：双拍欢快左右摇摆小踏步（左倾轻跃 → 落回 → 右倾轻跃），刚体零压扁、情绪价值拉满
                let stepArc = abs(sin(theta))
                let easedArc = pow(stepArc, 0.85)
                let maxLift = max(3.8, min(8.5, size * 0.13))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(easedArc),
                    rotation: 7.5 * sin(theta),
                    airborne: CGFloat(easedArc),
                    energyPulse: 0.46 + 0.54 * easedArc
                )
            }
        }

        let maxLiftRatio: CGFloat = 0.30
        let squatLiftRatio: CGFloat = 0.08
        let landingLiftRatio: CGFloat = 0.06

        if p < 0.14 {
            // 蓄力微蹲：压实、微微下沉
            let u = easeInOut(p / 0.14)
            return LogoPose(
                scaleX: 1 + 0.12 * u,
                scaleY: 1 - 0.14 * u,
                lift: -size * squatLiftRatio * u
            )
        }

        if p < 0.62 {
            let u = (p - 0.14) / 0.48
            // 起跳初段迅速释放蹲姿（20% 内归一），避免与蓄力段出现姿态突跳。
            let release = 1 - easeOutCubic(min(u / 0.20, 1))
            // 抛物线包络：0 → 1 → 0
            let arc = CGFloat(sin(Double.pi * Double(u)))
            let airStretch = arc
            let baseRotation: Double = switch brand {
            case .gemini:
                10 * sin(2 * Double.pi * Double(u))
            case .claude:
                12 * sin(2 * Double.pi * Double(u))
            case .codex:
                8 * sin(2 * Double.pi * Double(u))
            case .workbuddy:
                9 * sin(2 * Double.pi * Double(u))
            case .dsh:
                9 * sin(2 * Double.pi * Double(u))
            case .copilot:
                9 * sin(2 * Double.pi * Double(u))
            case .pi:
                0
            }
            return LogoPose(
                scaleX: 1 + 0.12 * release - 0.07 * airStretch,
                scaleY: 1 - 0.14 * release + 0.08 * airStretch,
                // 起跳初段仍带着蹲姿的下沉量（负 lift），随 release 归零后才真正离地升空，
                // 保证与蓄力末帧姿态连续，不会出现“从脚下瞬间跳到空中”的突跳。
                lift: -size * squatLiftRatio * release + size * maxLiftRatio * arc,
                rotation: baseRotation,
                airborne: airStretch
            )
        }

        if p < 0.76 {
            // 落地缓冲：一脚踩下去，整块微微压扁
            let u = easeOutCubic((p - 0.62) / 0.14)
            return LogoPose(
                scaleX: 1 + 0.09 * u,
                scaleY: 1 - 0.11 * u,
                lift: -size * landingLiftRatio * u
            )
        }

        // 站立：从缓冲压扁回弹到自然比例，带一丝站立呼吸
        let u = easeOutCubic((p - 0.76) / 0.24)
        let breath = 1 + 0.014 * u * CGFloat(sin(2 * Double.pi * Double((p - 0.76) / 0.24)))
        let startScaleX: CGFloat = 1.09
        let startScaleY: CGFloat = 0.89
        return LogoPose(
            scaleX: (startScaleX + (1 - startScaleX) * u) * breath,
            scaleY: (startScaleY + (1 - startScaleY) * u) * breath,
            lift: -size * landingLiftRatio * (1 - u)
        )
    }

    private static func easeOutCubic(_ t: CGFloat) -> CGFloat {
        let x = min(max(t, 0), 1)
        let inv = 1 - x
        return 1 - inv * inv * inv
    }

    private static func easeInOut(_ t: CGFloat) -> CGFloat {
        let x = min(max(t, 0), 1)
        return x * x * (3 - 2 * x)
    }
}
