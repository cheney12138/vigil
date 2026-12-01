import AppKit
import SwiftUI

// ============================================================================
// AgentLogoView — 官方矢量 Agent 标识 + processing 跳跃动效
//
// 两个品牌，全部用 Path / Shape 手绘，不依赖任何图片资源或第三方库：
//   1. Pi（https://pi.dev/logo-auto.svg，viewBox 0 0 800 800）
//      三色方块的官方原始坐标逐点 1:1 转录，仅把绘制包围盒
//      (165.29 … 634.72) 归一到视图 frame，保持官方比例与几何关系。
//   2. Gemini 四角星芒（viewBox 0 0 192 192）
//      从 (96,8) 起手，四条凹贝塞尔曲线（控制柄系数 0.5523）绕行
//      (184,96) → (96,184) → (8,96) 闭合，填充 Aurora 极光渐变。
//
// 动效：`TimelineView(.animation(paused: !isProcessing))` 逐帧推进。
//   - 空闲时整个时间线暂停 → 0 CPU 消耗；
//   - 活跃时 0.86s 一个循环：蓄力下蹲 → 抛物线起跳（Gemini 空中微旋）
//              → 落地缓冲 → 站立呼吸，底部配一条随高度收窄淡出的接地微影。
//
// macOS 26 渲染红线：本文件不出现 `.blur(...)` / `.compositingGroup()`，
// 柔光与接地影全部用 RadialGradient / Ellipse，动效只用
// offset / scaleEffect / rotationEffect / opacity。
// ============================================================================

// MARK: - 品牌识别

enum AgentBrand: Equatable, Sendable {
    case pi
    case gemini

    /// 识别规则（大小写不敏感）：gemini / antigravity / agy → Gemini，其余全部回落 Pi。
    init(agentType: String) {
        let lowered = agentType.lowercased()
        if lowered.contains("gemini") || lowered.contains("antigravity") || lowered.contains("agy") {
            self = .gemini
        } else {
            self = .pi
        }
    }

    /// 展示名：已知品牌用官方写法，未知 agent 保留原始标识（不冒充别的品牌）。
    static func displayName(for agentType: String) -> String {
        let trimmed = agentType.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Pi" }
        switch AgentBrand(agentType: trimmed) {
        case .gemini:
            return "Gemini"
        case .pi:
            let lowered = trimmed.lowercased()
            if lowered.contains("pi") && lowered.count <= 4 {
                return "Pi"
            }
            return trimmed.prefix(1).uppercased() + trimmed.dropFirst()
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

// MARK: - 动效姿态

/// 单帧姿态。`lift` 为正表示向上位移（pt）。
private struct LogoPose: Equatable {
    var scaleX: CGFloat = 1
    var scaleY: CGFloat = 1
    var lift: CGFloat = 0
    var rotation: Double = 0
    /// 0 = 双脚沾地，1 = 抛物线最高点（接地影据此收窄淡出）。
    var airborne: CGFloat = 0
}

// MARK: - AgentLogoView

struct AgentLogoView: View {
    let agentType: String
    let isProcessing: Bool
    var size: CGFloat = 15

    /// 弹跳周期：0.86s 一个完整呼吸循环
    private static let period: Double = 0.86
    /// 所有实例共享节拍原点：同屏多个 Logo 不会各跳各的。
    private static let epoch = Date(timeIntervalSinceReferenceDate: 0)

    private var brand: AgentBrand { AgentBrand(agentType: agentType) }

    // 布局盒高度严格等于图标自身 `size`，让静止态视觉中心与同排状态灯/文字 0px 严丝合缝对齐；
    // 跳跃时的上移（最大 0.30 * size ≈ 4.5pt）直接利用父容器留白溢出渲染，不拉高自身占位导致整体下沉。
    private var canvasWidth: CGFloat { size * 1.15 }
    private var canvasHeight: CGFloat { size }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: !isProcessing)) { context in
            let pose = Self.pose(at: context.date, processing: isProcessing, brand: brand, size: size)

            ZStack(alignment: .center) {
                if isProcessing {
                    groundShadow(pose: pose)
                        .offset(y: size * 0.54)
                }

                mark
                    .frame(width: size, height: size)
                    .scaleEffect(x: pose.scaleX, y: pose.scaleY, anchor: .bottom)
                    .rotationEffect(.degrees(pose.rotation), anchor: .bottom)
                    .offset(y: -pose.lift)
            }
            .frame(width: canvasWidth, height: canvasHeight, alignment: .center)
        }
        .frame(width: canvasWidth, height: canvasHeight, alignment: .center)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }

    // MARK: 官方 Gemini Aurora 图像缓存（源自 gstatic gemini_sparkle_aurora SVG）

    private static let geminiAuroraImage: NSImage? = {
        if let url = Bundle.main.url(forResource: "gemini_aurora", withExtension: "png"),
           let image = NSImage(contentsOf: url) {
            return image
        }
        // swift run 开发直跑（未打 .app bundle）兜底读取仓库内 Resources 目录
        let sourceURL = URL(fileURLWithPath: #filePath)
        let devURL = sourceURL
            .deletingLastPathComponent() // Views
            .deletingLastPathComponent() // AgentPulseNotch
            .deletingLastPathComponent() // Sources
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Resources/gemini_aurora.png")
        return NSImage(contentsOf: devURL)
    }()

    // MARK: 品牌矢量 / 官方图像

    @ViewBuilder
    private var mark: some View {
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
                    .scaledToFit()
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
        }
    }

    // MARK: 接地微影（越高越窄越淡，零 blur）

    private func groundShadow(pose: LogoPose) -> some View {
        let airborne = min(max(pose.airborne, 0), 1)
        let width = size * 0.60 * (1 - 0.44 * airborne)
        let height = size * 0.13 * (1 - 0.18 * airborne)
        let strength = 0.46 * (1 - 0.70 * airborne)

        return Ellipse()
            .fill(
                RadialGradient(
                    colors: [
                        Color.black.opacity(strength),
                        Color.black.opacity(strength * 0.35),
                        Color.black.opacity(0),
                    ],
                    center: .center,
                    startRadius: 0,
                    endRadius: max(1, width * 0.5)
                )
            )
            .frame(width: max(1, width), height: max(1, height))
    }

    // MARK: 关键帧

    private static func pose(at date: Date, processing: Bool, brand: AgentBrand, size: CGFloat) -> LogoPose {
        guard processing else { return LogoPose() }
        let elapsed = date.timeIntervalSince(epoch)
        guard elapsed.isFinite else { return LogoPose() }
        var phase = elapsed.truncatingRemainder(dividingBy: period) / period
        if phase < 0 { phase += 1 }
        return pose(forPhase: CGFloat(phase), brand: brand, size: size)
    }

    /// 相位 → 姿态。0.86s 均分为四段：
    ///   0.00–0.14 蓄力微蹲 / 0.14–0.62 抛物线起跳 / 0.62–0.76 落地缓冲 / 0.76–1.00 站立呼吸
    private static func pose(forPhase phase: CGFloat, brand: AgentBrand, size: CGFloat) -> LogoPose {
        let p = min(max(phase, 0), 0.9999)

        if p < 0.14 {
            // 蓄力微蹲：压实、微微下沉
            let u = easeInOut(p / 0.14)
            return LogoPose(
                scaleX: 1 + 0.12 * u,
                scaleY: 1 - 0.14 * u,
                lift: -size * 0.08 * u
            )
        }

        if p < 0.62 {
            let u = (p - 0.14) / 0.48
            // 起跳初段迅速释放蹲姿（20% 内归一），避免与蓄力段出现姿态突跳。
            let release = 1 - easeOutCubic(min(u / 0.20, 1))
            // 抛物线包络：0 → 1 → 0
            let arc = CGFloat(sin(Double.pi * Double(u)))
            let airStretch = arc
            let rotation: Double = brand == .gemini
                ? 10 * sin(2 * Double.pi * Double(u))
                : 0
            return LogoPose(
                scaleX: 1 + 0.12 * release - 0.07 * airStretch,
                scaleY: 1 - 0.14 * release + 0.08 * airStretch,
                // 起跳初段仍带着蹲姿的下沉量（负 lift），随 release 归零后才真正离地升空，
                // 保证与蓄力末帧姿态连续，不会出现“从脚下瞬间跳到空中”的突跳。
                lift: -size * 0.08 * release + size * 0.30 * arc,
                rotation: rotation,
                airborne: airStretch
            )
        }

        if p < 0.76 {
            // 落地缓冲：一脚踩下去，整块微微压扁
            let u = easeOutCubic((p - 0.62) / 0.14)
            return LogoPose(
                scaleX: 1 + 0.09 * u,
                scaleY: 1 - 0.11 * u,
                lift: -size * 0.06 * u
            )
        }

        // 站立：从缓冲压扁回弹到自然比例，带一丝站立呼吸
        let u = easeOutCubic((p - 0.76) / 0.24)
        let breath = 1 + 0.014 * u * CGFloat(sin(2 * Double.pi * Double((p - 0.76) / 0.24)))
        return LogoPose(
            scaleX: (1.09 + (1 - 1.09) * u) * breath,
            scaleY: (0.89 + (1 - 0.89) * u) * breath,
            lift: -size * 0.06 * (1 - u)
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
