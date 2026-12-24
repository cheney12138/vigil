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
            switch lowered {
            case "opencode":
                return "OpenCode"
            case "qwen-code", "qwen_code":
                return "Qwen Code"
            case "kilo-code", "kilocode", "kilo_code":
                return "Kilo Code"
            case "factory-droid", "droid":
                return "Factory Droid"
            case "kimi-cli", "kimi_cli", "kimi-code":
                return "Kimi CLI"
            case "goose":
                return "Block Goose"
            case "kiro", "kiro-cli", "kiro-crew":
                return "Kiro"
            case "cline":
                return "Cline"
            case "openhands":
                return "OpenHands"
            case "otel-agent":
                return "OTel Agent"
            default:
                return trimmed.prefix(1).uppercased() + trimmed.dropFirst()
            }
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

    /// 按 `agentType` 返回特征色：7 大精装宿主使用专属品牌色，未知/长尾 OTLP 工具统一兜底为素体玉守的温润玉青色，避免冒充 Pi 珊瑚红。
    public static func accentColor(for agentType: String) -> Color {
        guard AgentLogoView.isRecognizedBrand(agentType: agentType) else {
            return AgentLogoPalette.yushouJade
        }
        return AgentBrand(agentType: agentType).accentColor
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

    /// 素体玉守兜底温润玉青色（未知 / 长尾 OTLP 宿主统一特征色）
    static let yushouJade = Color(agentPulseHex: 0xC8E3DC)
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

// MARK: - 形态分层策略

public enum AgentMascotPresentationStyle: Equatable, Sendable {
    case auto
    case pixelSprite
    case showcase3D
}

// MARK: - AgentLogoView

public struct AgentLogoView: View {
    public let agentType: String
    public let isProcessing: Bool
    public var size: CGFloat = 15
    public var isVisible: Bool = true
    public let presentationStyle: AgentMascotPresentationStyle

    public static let mascotSizeThreshold: CGFloat = 20
    public static let showcase3DSizeThreshold: CGFloat = 72
    public static let fallbackMascotResourceName = "agent_mascot_base"

    public static let pixelSpriteFrameCount: Int = 8
    public static let pixelWorkingFPS: Double = 7.5
    public static let pixelIdleFPS: Double = 2.5

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    public init(
        agentType: String,
        isProcessing: Bool,
        size: CGFloat = 15,
        isVisible: Bool = true,
        presentationStyle: AgentMascotPresentationStyle = .auto
    ) {
        self.agentType = agentType
        self.isProcessing = isProcessing
        self.size = size
        self.isVisible = isVisible
        self.presentationStyle = presentationStyle
    }

    public static func shouldAnimate(
        isProcessing: Bool,
        isVisible: Bool = true,
        drawerVisible: Bool = true,
        reduceMotion: Bool
    ) -> Bool {
        isProcessing && isVisible && drawerVisible && !reduceMotion
    }

    /// 帧率上限：3D 手办保持 60fps 丝滑，20pt 以下紧凑图标降为 30fps，避免 120Hz ProMotion 无谓布局刷新。
    public static func animationFrameInterval(forSize size: CGFloat) -> TimeInterval {
        shouldUseMascot(forSize: size) ? (1.0 / 60.0) : (1.0 / 30.0)
    }

    /// 2D 图标平滑漂浮周期：1.12s 轻盈律动
    private static let period: Double = 1.12
    /// 3D 硬件手办性格化微悬浮周期（1.36s–1.65s，兼顾 120Hz 亚像素丝滑与克制精致感）
    private static func mascotPeriod(for brand: AgentBrand) -> Double {
        switch brand {
        case .gemini:
            return 1.55
        case .codex:
            return 1.65
        case .dsh:
            return 1.48
        case .copilot:
            return 1.42
        case .claude, .pi, .workbuddy:
            return 1.36
        }
    }
    /// 所有实例共享节拍原点：同屏多个 Logo 不会各跳各的。
    private static let epoch = Date(timeIntervalSinceReferenceDate: 0)

    private var brand: AgentBrand { AgentBrand(agentType: agentType) }
    private var isRecognizedKnownAgent: Bool { Self.isRecognizedBrand(agentType: agentType) }

    /// 区分 7 大已精装宿主与未来通过 OTLP / 通用 Hook 接入的未知宿主：
    /// 未知宿主在 3D / 像素态统一使用纯白素体「玉守」（`agent_mascot_base` / `agent_pixel_base_*`），避免冒充 Pi。
    public static func isRecognizedBrand(agentType: String) -> Bool {
        let lowered = agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowered.isEmpty {
            return true
        }
        if AgentBrand(agentType: lowered) != .pi {
            return true
        }
        return lowered == "pi"
            || lowered == "pi-coding-agent"
            || lowered == "pi_coding_agent"
            || lowered == "pi-agent"
            || lowered == "pi_agent"
            || lowered == "pi-jsonl"
            || lowered == "pi-mono"
            || lowered == "pi_mono"
            || lowered.hasPrefix("pi:")
            || lowered.hasPrefix("pi/")
    }

    public static func shouldUseMascot(forSize size: CGFloat) -> Bool {
        size >= mascotSizeThreshold
    }

    public static func shouldUsePixelSprite(
        forSize size: CGFloat,
        style: AgentMascotPresentationStyle = .auto
    ) -> Bool {
        switch style {
        case .pixelSprite:
            return size >= mascotSizeThreshold
        case .showcase3D:
            return false
        case .auto:
            return size >= mascotSizeThreshold && size < showcase3DSizeThreshold
        }
    }

    public static func canonicalMascotResourceName(for brand: AgentBrand) -> String {
        switch brand {
        case .gemini:
            return "agent_mascot_antigravity"
        case .claude:
            return "agent_mascot_claude-code"
        case .codex:
            return "agent_mascot_codex"
        case .pi:
            return "agent_mascot_pi"
        case .workbuddy:
            return "agent_mascot_workbuddy"
        case .dsh:
            return "agent_mascot_dsh"
        case .copilot:
            return "agent_mascot_copilot"
        }
    }

    public static func pixelSpriteStripName(for brand: AgentBrand, isProcessing: Bool) -> String {
        let slug: String
        switch brand {
        case .gemini:
            slug = "antigravity"
        case .claude:
            slug = "claude-code"
        case .codex:
            slug = "codex"
        case .pi:
            slug = "pi"
        case .workbuddy:
            slug = "workbuddy"
        case .dsh:
            slug = "dsh"
        case .copilot:
            slug = "copilot"
        }
        return "agent_pixel_\(slug)_\(isProcessing ? "work" : "idle")"
    }

    public static func pixelSpriteFrameInterval(isProcessing: Bool) -> TimeInterval {
        isProcessing ? (1.0 / pixelWorkingFPS) : (1.0 / pixelIdleFPS)
    }

    public static func pixelFrameIndex(at date: Date, isProcessing: Bool) -> Int {
        let elapsed = date.timeIntervalSince(epoch)
        guard elapsed.isFinite else { return 0 }
        let fps = isProcessing ? pixelWorkingFPS : pixelIdleFPS
        let rawStep = floor(elapsed * fps + 1e-9)
        var mod = Int(rawStep.truncatingRemainder(dividingBy: Double(pixelSpriteFrameCount)))
        if mod < 0 {
            mod += pixelSpriteFrameCount
        }
        return mod
    }

    public static func shouldAnimatePixelSprite(
        isVisible: Bool = true,
        drawerVisible: Bool = true,
        reduceMotion: Bool
    ) -> Bool {
        isVisible && drawerVisible && !reduceMotion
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
        let pixelFrames = Self.resolvedPixelSpriteFrames(
            for: brand,
            isRecognizedKnownAgent: isRecognizedKnownAgent,
            isProcessing: isProcessing,
            size: size,
            style: presentationStyle
        )
        // 仅在真正需要动效时才挂载 TimelineView（像素态 7.5/2.5 FPS，3D 手办 60fps / 紧凑标 30fps）；
        // 空闲、隐藏、收起或减动效时直接渲染静态内容，彻底消除 CVDisplayLink / 120Hz 空转。
        Group {
            if let frames = pixelFrames, !frames.isEmpty {
                let shouldAnimatePixel = Self.shouldAnimatePixelSprite(
                    isVisible: isVisible,
                    drawerVisible: drawerVisible,
                    reduceMotion: reduceMotion
                )
                if shouldAnimatePixel {
                    TimelineView(
                        .periodic(
                            from: Self.epoch,
                            by: Self.pixelSpriteFrameInterval(isProcessing: isProcessing)
                        )
                    ) { context in
                        let idx = Self.pixelFrameIndex(at: context.date, isProcessing: isProcessing)
                        let frameImage = frames[idx < frames.count ? idx : 0]
                        pixelSpriteImage(frameImage)
                    }
                } else {
                    pixelSpriteImage(frames[0])
                }
            } else {
                if shouldAnimate {
                    TimelineView(
                        .animation(
                            minimumInterval: Self.animationFrameInterval(forSize: size)
                        )
                    ) { context in
                        let pose = Self.pose(at: context.date, processing: true, brand: brand, size: size)
                        logoContent(pose: pose, animated: true)
                    }
                } else {
                    logoContent(pose: LogoPose(), animated: false)
                }
            }
        }
        .frame(width: canvasWidth, height: canvasHeight, alignment: .center)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }

    private func pixelSpriteImage(_ frameImage: NSImage) -> some View {
        Image(nsImage: frameImage)
            .resizable()
            .interpolation(.none)
            .antialiased(false)
            .aspectRatio(contentMode: .fit)
            .frame(width: size, height: size)
    }

    @ViewBuilder
    private func logoContent(pose: LogoPose, animated: Bool) -> some View {
        ZStack(alignment: .center) {
            if animated {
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
                .transformEffect(CGAffineTransform(translationX: 0, y: -pose.lift))
        }
        .frame(width: canvasWidth, height: canvasHeight, alignment: .center)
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

    private static func downsampleCompactLogo(_ image: NSImage, maxPixelDimension: Int = 64) -> NSImage {
        guard let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            return image
        }
        let maxDim = max(cgImage.width, cgImage.height)
        guard maxDim > maxPixelDimension, cgImage.width > 0, cgImage.height > 0 else {
            return image
        }
        let scale = CGFloat(maxPixelDimension) / CGFloat(maxDim)
        let targetWidth = max(1, Int((CGFloat(cgImage.width) * scale).rounded()))
        let targetHeight = max(1, Int((CGFloat(cgImage.height) * scale).rounded()))
        guard let colorSpace = cgImage.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil,
                  width: targetWidth,
                  height: targetHeight,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: colorSpace,
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              ) else {
            return image
        }
        ctx.interpolationQuality = .high
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetWidth, height: targetHeight))
        guard let scaled = ctx.makeImage() else {
            return image
        }
        return NSImage(cgImage: scaled, size: NSSize(width: targetWidth, height: targetHeight))
    }

    private static func loadCompactLogoImage(named name: String) -> NSImage? {
        guard let raw = loadBundledLogoImage(named: name) else { return nil }
        return downsampleCompactLogo(raw)
    }

    private static let geminiAuroraImage: NSImage? = loadCompactLogoImage(named: "gemini_aurora")
    private static let claudeLogoImage: NSImage? = loadCompactLogoImage(named: "claude_logo")
    private static let codexLogoImage: NSImage? = loadCompactLogoImage(named: "codex_logo")
    private static let workbuddyLogoImage: NSImage? = loadCompactLogoImage(named: "workbuddy_logo")
    private static let dshLogoImage: NSImage? = loadCompactLogoImage(named: "dsh_logo")
    private static let copilotLogoImage: NSImage? = loadCompactLogoImage(named: "copilot_logo")

    private static let mascotImageCache: [String: NSImage] = {
        let resourceNames = [
            "agent_mascot_base",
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

    private static let pixelSpriteStripNames: [String] = [
        "agent_pixel_base_work",
        "agent_pixel_base_idle",
        "agent_pixel_antigravity_work",
        "agent_pixel_antigravity_idle",
        "agent_pixel_claude-code_work",
        "agent_pixel_claude-code_idle",
        "agent_pixel_codex_work",
        "agent_pixel_codex_idle",
        "agent_pixel_pi_work",
        "agent_pixel_pi_idle",
        "agent_pixel_workbuddy_work",
        "agent_pixel_workbuddy_idle",
        "agent_pixel_dsh_work",
        "agent_pixel_dsh_idle",
        "agent_pixel_copilot_work",
        "agent_pixel_copilot_idle",
    ]

    private static let pixelSpriteFramesCache: [String: [NSImage]] = {
        var cache: [String: [NSImage]] = [:]
        for stripName in pixelSpriteStripNames {
            guard let stripImage = loadBundledLogoImage(named: stripName),
                  let cgImage = stripImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                continue
            }
            let frameHeight = cgImage.height
            guard frameHeight > 0, cgImage.width == frameHeight * pixelSpriteFrameCount else {
                continue
            }
            var frames: [NSImage] = []
            frames.reserveCapacity(pixelSpriteFrameCount)
            for idx in 0..<pixelSpriteFrameCount {
                let cropRect = CGRect(
                    x: idx * frameHeight,
                    y: 0,
                    width: frameHeight,
                    height: frameHeight
                )
                guard let cropped = cgImage.cropping(to: cropRect) else {
                    frames.removeAll()
                    break
                }
                frames.append(
                    NSImage(
                        cgImage: cropped,
                        size: NSSize(width: frameHeight, height: frameHeight)
                    )
                )
            }
            if frames.count == pixelSpriteFrameCount {
                cache[stripName] = frames
            }
        }
        return cache
    }()

    public static func bundledPixelSpriteFrames(named stripName: String) -> [NSImage]? {
        pixelSpriteFramesCache[stripName]
    }

    private static func resolvedPixelSpriteFrames(
        for brand: AgentBrand,
        isRecognizedKnownAgent: Bool = true,
        isProcessing: Bool,
        size: CGFloat,
        style: AgentMascotPresentationStyle
    ) -> [NSImage]? {
        guard shouldUsePixelSprite(forSize: size, style: style) else {
            return nil
        }
        let fallbackStrip = isProcessing ? "agent_pixel_base_work" : "agent_pixel_base_idle"
        guard isRecognizedKnownAgent else {
            return bundledPixelSpriteFrames(named: fallbackStrip)
        }
        return bundledPixelSpriteFrames(named: pixelSpriteStripName(for: brand, isProcessing: isProcessing))
            ?? bundledPixelSpriteFrames(named: fallbackStrip)
    }

    // MARK: 品牌官方图像 / 3D 手办 / 矢量兜底

    @ViewBuilder
    private var mark: some View {
        let mascotName = isRecognizedKnownAgent
            ? Self.canonicalMascotResourceName(for: brand)
            : Self.fallbackMascotResourceName
        if Self.shouldUseMascot(forSize: size),
           let mascotImage = Self.bundledMascotImage(named: mascotName)
            ?? Self.bundledMascotImage(named: Self.fallbackMascotResourceName) {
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
        if !isRecognizedKnownAgent {
            if let fallbackImage = Self.bundledMascotImage(named: Self.fallbackMascotResourceName) {
                Image(nsImage: fallbackImage)
                    .resizable()
                    .interpolation(.high)
                    .antialiased(true)
                    .aspectRatio(contentMode: .fit)
            } else {
                Image(systemName: "terminal")
                    .font(.system(size: max(10, size * 0.68), weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.68))
            }
        } else {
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

        case .codex:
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

        case .workbuddy:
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

        case .dsh:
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

        case .copilot:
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

    // MARK: 底座接地微影（零发光盘 / 零 blur）

    private func mascotEnergyBase(pose: LogoPose) -> some View {
        let airborne = min(max(pose.airborne, 0), 1)
        let shadowWidth = max(1, size * 0.54)
        let shadowHeight = max(1, size * 0.11)
        let shadowScale = 1.0 - 0.22 * airborne
        let shadowOpacity = 1.0 - 0.35 * Double(airborne)

        return Ellipse()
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
            .scaleEffect(x: shadowScale, y: 1.0 - 0.12 * airborne)
            .opacity(shadowOpacity)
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
    /// - 3D 手办（size >= 20）：严格刚体零形变（`scaleX/Y = 1`），保留 >= 3.8pt 充足行程与克制微倾
    ///   （`±4.5°..±6.5°`），全程 C∞ 平滑余弦律动，彻底杜绝小尺寸步进卡顿感；
    /// - 2D 矢量标（size < 20）：刚体平滑轻浮（>= 3.2pt 行程，零卡通压扁）。
    static func pose(forPhase phase: CGFloat, brand: AgentBrand, size: CGFloat) -> LogoPose {
        let p = min(max(phase, 0), 0.9999)
        let theta = 2.0 * Double.pi * Double(p)
        let u = 0.5 - 0.5 * cos(theta)
        if shouldUseMascot(forSize: size) {
            switch brand {
            case .gemini:
                let maxLift = max(4.2, min(8.0, size * 0.145))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(u),
                    rotation: 4.5 * sin(theta),
                    airborne: CGFloat(u),
                    energyPulse: 0.48 + 0.52 * u
                )
            case .codex:
                let maxLift = max(3.8, min(7.0, size * 0.12))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(u),
                    rotation: 6.5 * sin(theta),
                    airborne: CGFloat(u),
                    energyPulse: 0.50 + 0.50 * abs(sin(theta))
                )
            case .dsh:
                let maxLift = max(4.0, min(7.6, size * 0.135))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(u),
                    rotation: 5.0 * sin(theta),
                    airborne: CGFloat(u),
                    energyPulse: 0.48 + 0.52 * u
                )
            case .copilot:
                let maxLift = max(4.2, min(8.0, size * 0.145))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(u),
                    rotation: 4.8 * sin(theta),
                    airborne: CGFloat(u),
                    energyPulse: 0.50 + 0.50 * u
                )
            case .claude, .pi, .workbuddy:
                // 双拍 C∞ 平滑余弦起伏（0.5 - 0.5*cos(2θ)），谷底一阶导数为 0，消除折点顿挫
                let smoothStep = 0.5 - 0.5 * cos(2.0 * theta)
                let maxLift = max(3.8, min(7.2, size * 0.125))
                return LogoPose(
                    scaleX: 1.0,
                    scaleY: 1.0,
                    lift: maxLift * CGFloat(smoothStep),
                    rotation: 5.2 * sin(theta),
                    airborne: CGFloat(smoothStep),
                    energyPulse: 0.46 + 0.54 * smoothStep
                )
            }
        }

        let maxLift: CGFloat = max(3.2, size * 0.24)
        return LogoPose(
            scaleX: 1.0,
            scaleY: 1.0,
            lift: maxLift * CGFloat(u),
            rotation: brand == .pi ? 0 : 3.5 * sin(theta),
            airborne: CGFloat(u),
            energyPulse: 0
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
