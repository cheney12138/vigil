import AppKit
import SwiftUI

// ============================================================================
// SettingsSchematics — Vigil 设置面板定制矢量图谱与品牌铭牌
//
// 严格遵循 macOS 26 渲染红线（不使用 `.blur(...)` 与 `.compositingGroup()`）。
// ============================================================================

// MARK: - 共享品牌图标资源与高保真绘制

enum VigilBrandIconAsset {
    static let image: NSImage? = loadBrandIcon()

    private static func loadBrandIcon() -> NSImage? {
        if let url = Bundle.main.url(forResource: "app_icon_ui", withExtension: "png"),
           let image = NSImage(contentsOf: url) {
            return image
        }
        if let url = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
           let image = NSImage(contentsOf: url) {
            return image
        }
        // SwiftPM 测试 / 无 .app bundle 时的源码相对路径兜底
        let fallbackURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // Settings
            .deletingLastPathComponent() // Views
            .deletingLastPathComponent() // AgentPulseNotch
            .deletingLastPathComponent() // Sources
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Resources/app_icon_ui.png")
        if let image = NSImage(contentsOf: fallbackURL) {
            return image
        }
        return NSApp?.applicationIconImage
    }
}

struct VigilBrandIconArtwork: View {
    let size: CGFloat

    private var cornerRadius: CGFloat {
        size * 0.2237
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        Group {
            if let brandIcon = VigilBrandIconAsset.image {
                Image(nsImage: brandIcon)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
            } else {
                shape
                    .fill(PulsePalette.emerald.opacity(0.2))
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: - 左侧栏品牌铭牌

struct VigilSidebarBrandHeader: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Vigil")
                .font(VigilSettingsTypography.cardTitle)
                .tracking(-0.2)
                .foregroundStyle(VigilSettingsTheme.pageTitle)
            Text("Agent 心电监护仪")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.metaText)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - 「关于」页顶部 Hero 品牌展台

/// 关于页 Hero 雷达网格上的动态心电示波带（复刻运行中翠绿 QRS 主波 + 青蓝副波样式，
/// 严格纯 Canvas 几何绘制，零 `.blur` / `.compositingGroup()`，并遵循减弱动态效果）。
private struct AboutHeroEcgSweepView: View {
    let reduceMotion: Bool

    @Environment(\.vigilSettingsWindowVisible) private var settingsWindowVisible

    private var isPaused: Bool {
        !settingsWindowVisible || reduceMotion
    }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: isPaused)) { timeline in
            ecgCanvas(time: isPaused ? 1.4 : timeline.date.timeIntervalSinceReferenceDate)
        }
    }

    private func ecgCanvas(time: TimeInterval) -> some View {
        Canvas { ctx, size in
            let midY = size.height * 0.56
            let peakAmp: CGFloat = 13.5
            let samples = max(140, Int(size.width * 0.9))
            let cycles = max(3.2, Double(size.width) / 138.0)
            let scrollSpeed = 0.52

            var primaryPath = Path()
            var secondaryPath = Path()

            for i in 0...samples {
                let u = Double(i) / Double(samples)
                let x = CGFloat(u) * size.width

                let p1 = u * cycles - time * scrollSpeed
                let v1 = VitalWaveSynth.ecgComplex(p1, seed: 701)

                let p2 = u * cycles - time * scrollSpeed - 0.075
                let v2 = VitalWaveSynth.ecgComplex(p2, seed: 709) * 0.52

                let pt1 = CGPoint(x: x, y: midY - CGFloat(v1) * peakAmp)
                let pt2 = CGPoint(x: x, y: midY - CGFloat(v2) * peakAmp)

                if i == 0 {
                    primaryPath.move(to: pt1)
                    secondaryPath.move(to: pt2)
                } else {
                    primaryPath.addLine(to: pt1)
                    secondaryPath.addLine(to: pt2)
                }
            }

            let secondaryShading = edgeFadedShading(color: PulsePalette.sky, alpha: 0.30, size: size)
            let primaryShading = edgeFadedShading(color: PulsePalette.emerald, alpha: 0.86, size: size)

            ctx.stroke(
                secondaryPath,
                with: secondaryShading,
                style: StrokeStyle(lineWidth: 1.15, lineCap: .round, lineJoin: .round)
            )
            ctx.stroke(
                primaryPath,
                with: primaryShading,
                style: StrokeStyle(lineWidth: 1.65, lineCap: .round, lineJoin: .round)
            )
        }
    }

    private func edgeFadedShading(
        color: Color,
        alpha: Double,
        size: CGSize
    ) -> GraphicsContext.Shading {
        .linearGradient(
            Gradient(stops: [
                .init(color: color.opacity(0.0), location: 0.0),
                .init(color: color.opacity(alpha), location: 0.14),
                .init(color: color.opacity(alpha), location: 0.86),
                .init(color: color.opacity(0.0), location: 1.0),
            ]),
            startPoint: CGPoint(x: 0, y: size.height * 0.5),
            endPoint: CGPoint(x: size.width, y: size.height * 0.5)
        )
    }
}

struct VigilAboutBrandHeroCard: View {
    let versionText: String

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isIconHovered = false
    @State private var isRepoLinkHovered = false

    private static let githubRepoURL = URL(string: "https://github.com/cheney12138/vigil")!

    /// 品牌图标渲染尺寸与内部心电基线纵坐标比例（对应 app_icon_ui.png 视觉心电横轴 68.3% 处）。
    private let iconSize: CGFloat = 122
    private let heroTopPadding: CGFloat = 26
    private let ecgBandHeight: CGFloat = 46

    private var ecgBandTopOffset: CGFloat {
        // 让示波基线（band 内部 56% 处）精准对齐 App 图标中的翡翠心电横线
        heroTopPadding + iconSize * 0.683 - ecgBandHeight * 0.56
    }

    var body: some View {
        ZStack(alignment: .top) {
            // 深邃午夜精密底板 + 居中柔和径向翠绿氛围底光（零 .blur，严格遵守 macOS 26 渲染红线）
            LinearGradient(
                colors: [
                    Color(red: 0.055, green: 0.082, blue: 0.13),
                    Color(red: 0.045, green: 0.065, blue: 0.105)
                ],
                startPoint: .top,
                endPoint: .bottom
            )

            RadialGradient(
                colors: [
                    PulsePalette.emerald.opacity(0.16),
                    PulsePalette.emerald.opacity(0.045),
                    Color.clear
                ],
                center: UnitPoint(x: 0.5, y: 0.46),
                startRadius: 10,
                endRadius: 190
            )

            Canvas { context, size in
                let step: CGFloat = 20
                var grid = Path()
                var x: CGFloat = step
                while x < size.width {
                    grid.move(to: CGPoint(x: x, y: 0))
                    grid.addLine(to: CGPoint(x: x, y: size.height))
                    x += step
                }
                var y: CGFloat = step
                while y < size.height {
                    grid.move(to: CGPoint(x: 0, y: y))
                    grid.addLine(to: CGPoint(x: size.width, y: y))
                    y += step
                }
                context.stroke(grid, with: .color(Color.white.opacity(0.024)), lineWidth: 0.6)
            }

            // 沿 App 图标心电轴线横穿展台的动态示波动画
            AboutHeroEcgSweepView(reduceMotion: reduceMotion)
                .frame(maxWidth: .infinity)
                .frame(height: ecgBandHeight)
                .padding(.top, ecgBandTopOffset)
                .allowsHitTesting(false)

            VStack(spacing: 12) {
                VigilBrandIconArtwork(size: iconSize)
                    .scaleEffect(isIconHovered && !reduceMotion ? 1.035 : 1.0)
                    .animation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.72), value: isIconHovered)
                    .onHover { hovering in
                        isIconHovered = hovering
                    }

                VStack(spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("Vigil")
                            .font(VigilSettingsTypography.pageTitle)
                            .foregroundStyle(VigilSettingsTheme.pageTitle)

                        Text(versionText)
                            .font(VigilSettingsTypography.codeMedium)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                    }

                    Button {
                        NSWorkspace.shared.open(Self.githubRepoURL)
                    } label: {
                        HStack(spacing: 4) {
                            Text("https://github.com/cheney12138/vigil")
                                .font(VigilSettingsTypography.code)
                            Image(systemName: "arrow.up.right")
                                .font(VigilSettingsTypography.captionStrong)
                        }
                        .foregroundStyle(isRepoLinkHovered ? PulsePalette.sky : Color.white.opacity(0.56))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .onHover { hovering in
                        isRepoLinkHovered = hovering
                    }
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isRepoLinkHovered)
                    .help("在浏览器打开 Vigil GitHub 开源仓库")
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.top, heroTopPadding)
            .padding(.bottom, 26)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color.white.opacity(0.09), lineWidth: 1)
        )
    }
}

// MARK: - 精密仪器网格底板

private struct VigilSchematicFrame<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        ZStack {
            VigilSettingsTheme.schematicBackground

            Canvas { context, size in
                let step: CGFloat = 18
                var grid = Path()
                var x: CGFloat = step
                while x < size.width {
                    grid.move(to: CGPoint(x: x, y: 0))
                    grid.addLine(to: CGPoint(x: x, y: size.height))
                    x += step
                }
                var y: CGFloat = step
                while y < size.height {
                    grid.move(to: CGPoint(x: 0, y: y))
                    grid.addLine(to: CGPoint(x: size.width, y: y))
                    y += step
                }
                context.stroke(grid, with: .color(Color.white.opacity(0.03)), lineWidth: 0.75)
            }

            content()
        }
        .frame(height: 116)
        .frame(maxWidth: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(Color.white.opacity(0.08), lineWidth: 1)
        )
    }
}

// MARK: - Tab 1: 岛体与屏幕交互式双屏矢量图

struct IslandScreenSchematicBanner: View {
    let placementMode: ScreenPlacementMode
    let hoverToExpandEnabled: Bool
    let hoverDelayPreset: HoverDelayPreset
    let isPinned: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var targetsRightScreen: Bool {
        placementMode != .builtInNotch
    }

    private var hoverSpreadFactor: CGFloat {
        switch hoverDelayPreset {
        case .fast: return 0.72
        case .standard: return 1.0
        case .relaxed: return 1.32
        }
    }

    var body: some View {
        VigilSchematicFrame {
            GeometryReader { geo in
                let midX = geo.size.width / 2
                let leftCenterX = midX - 96
                let rightCenterX = midX + 96
                let leftTopY: CGFloat = 17
                let rightTopY: CGFloat = 14
                let islandX = targetsRightScreen ? rightCenterX : leftCenterX
                let islandTopY = targetsRightScreen ? rightTopY : leftTopY

                ZStack(alignment: .topLeading) {
                    // 双屏线框 + 飞线轨迹 + 感应波纹
                    Canvas { context, _ in
                        drawMacBookScreen(
                            in: &context,
                            centerX: leftCenterX,
                            topY: leftTopY,
                            isHighlighted: placementMode == .builtInNotch || placementMode == .followMouse,
                            isPrimaryTarget: placementMode == .builtInNotch
                        )

                        drawExternalDisplay(
                            in: &context,
                            centerX: rightCenterX,
                            topY: rightTopY,
                            isHighlighted: placementMode == .primaryDisplay || placementMode == .followMouse,
                            isPrimaryTarget: placementMode == .primaryDisplay
                        )

                        if placementMode == .followMouse {
                            drawFollowMouseTrajectory(
                                in: &context,
                                from: CGPoint(x: leftCenterX + 18, y: leftTopY + 34),
                                to: CGPoint(x: rightCenterX - 24, y: rightTopY + 18)
                            )
                        }

                        if hoverToExpandEnabled {
                            drawHoverRipples(
                                in: &context,
                                origin: CGPoint(x: islandX, y: islandTopY + (isPinned ? 14 : 6)),
                                spread: hoverSpreadFactor
                            )
                        }
                    }

                    // 显示器底部标签
                    Text("内建刘海屏")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(
                            Color.white.opacity(placementMode == .builtInNotch || placementMode == .followMouse ? 0.72 : 0.34)
                        )
                        .frame(width: 112)
                        .position(x: leftCenterX, y: 101)

                    Text(placementMode == .primaryDisplay ? "主显示器 · 已锁定" : "外接显示器")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(
                            Color.white.opacity(placementMode != .builtInNotch ? 0.72 : 0.34)
                        )
                        .frame(width: 124)
                        .position(x: rightCenterX, y: 101)

                    // 实时弹簧迁移的灵动岛矢量胶囊
                    SchematicIslandPill(
                        isPinned: isPinned,
                        hoverEnabled: hoverToExpandEnabled,
                        accent: placementMode == .builtInNotch ? PulsePalette.emerald : PulsePalette.sky
                    )
                    .position(
                        x: islandX,
                        y: islandTopY + (isPinned ? 15.5 : 5.5)
                    )
                }
            }
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.16)
                    : .spring(response: 0.36, dampingFraction: 0.78),
                value: placementMode
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.16)
                    : .spring(response: 0.30, dampingFraction: 0.78),
                value: isPinned
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: hoverToExpandEnabled
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: hoverDelayPreset
            )
        }
    }

    private func drawMacBookScreen(
        in context: inout GraphicsContext,
        centerX: CGFloat,
        topY: CGFloat,
        isHighlighted: Bool,
        isPrimaryTarget: Bool
    ) {
        let w: CGFloat = 108
        let h: CGFloat = 64
        let rect = CGRect(x: centerX - w / 2, y: topY, width: w, height: h)
        let screenPath = Path(roundedRect: rect, cornerRadius: 5.5)

        if isPrimaryTarget {
            context.fill(
                screenPath,
                with: .radialGradient(
                    Gradient(colors: [PulsePalette.emerald.opacity(0.16), Color.clear]),
                    center: CGPoint(x: centerX, y: topY + 8),
                    startRadius: 4,
                    endRadius: 68
                )
            )
        } else {
            context.fill(screenPath, with: .color(Color.white.opacity(0.02)))
        }

        context.stroke(
            screenPath,
            with: .color(
                isPrimaryTarget
                    ? PulsePalette.emerald.opacity(0.72)
                    : Color.white.opacity(isHighlighted ? 0.30 : 0.14)
            ),
            lineWidth: isPrimaryTarget ? 1.35 : 1.0
        )

        // 摄像头物理凹槽
        var notch = Path()
        notch.move(to: CGPoint(x: centerX - 11, y: topY))
        notch.addLine(to: CGPoint(x: centerX - 9, y: topY + 5))
        notch.addLine(to: CGPoint(x: centerX + 9, y: topY + 5))
        notch.addLine(to: CGPoint(x: centerX + 11, y: topY))
        notch.closeSubpath()
        context.fill(notch, with: .color(Color.black.opacity(0.85)))

        // 笔记本底座唇边
        let baseRect = CGRect(x: centerX - 62, y: topY + h + 2.5, width: 124, height: 4)
        context.fill(
            Path(roundedRect: baseRect, cornerRadius: 2),
            with: .color(Color.white.opacity(isHighlighted ? 0.24 : 0.11))
        )
    }

    private func drawExternalDisplay(
        in context: inout GraphicsContext,
        centerX: CGFloat,
        topY: CGFloat,
        isHighlighted: Bool,
        isPrimaryTarget: Bool
    ) {
        let w: CGFloat = 122
        let h: CGFloat = 68
        let rect = CGRect(x: centerX - w / 2, y: topY, width: w, height: h)
        let screenPath = Path(roundedRect: rect, cornerRadius: 5)

        if isPrimaryTarget {
            context.fill(
                screenPath,
                with: .radialGradient(
                    Gradient(colors: [PulsePalette.sky.opacity(0.16), Color.clear]),
                    center: CGPoint(x: centerX, y: topY + 10),
                    startRadius: 4,
                    endRadius: 72
                )
            )
        } else {
            context.fill(screenPath, with: .color(Color.white.opacity(0.02)))
        }

        context.stroke(
            screenPath,
            with: .color(
                isPrimaryTarget
                    ? PulsePalette.sky.opacity(0.75)
                    : Color.white.opacity(isHighlighted ? 0.30 : 0.14)
            ),
            lineWidth: isPrimaryTarget ? 1.35 : 1.0
        )

        // 显示器颈柱与底座
        let neck = CGRect(x: centerX - 6, y: topY + h, width: 12, height: 7)
        context.fill(Path(neck), with: .color(Color.white.opacity(isHighlighted ? 0.18 : 0.09)))
        let foot = CGRect(x: centerX - 20, y: topY + h + 7, width: 40, height: 2.5)
        context.fill(Path(roundedRect: foot, cornerRadius: 1.25), with: .color(Color.white.opacity(isHighlighted ? 0.24 : 0.11)))

        // 主屏锁定准星圆环
        if isPrimaryTarget {
            let anchorCenter = CGPoint(x: rect.maxX - 10, y: rect.maxY - 10)
            let ring = Path(ellipseIn: CGRect(x: anchorCenter.x - 4.5, y: anchorCenter.y - 4.5, width: 9, height: 9))
            context.stroke(ring, with: .color(PulsePalette.sky.opacity(0.85)), lineWidth: 1.1)
            let dot = Path(ellipseIn: CGRect(x: anchorCenter.x - 1.5, y: anchorCenter.y - 1.5, width: 3, height: 3))
            context.fill(dot, with: .color(PulsePalette.sky))
        }
    }

    private func drawFollowMouseTrajectory(
        in context: inout GraphicsContext,
        from start: CGPoint,
        to end: CGPoint
    ) {
        var arc = Path()
        arc.move(to: start)
        arc.addCurve(
            to: end,
            control1: CGPoint(x: start.x + 36, y: start.y - 26),
            control2: CGPoint(x: end.x - 42, y: end.y - 18)
        )
        context.stroke(
            arc,
            with: .color(PulsePalette.sky.opacity(0.65)),
            style: StrokeStyle(lineWidth: 1.35, lineCap: .round, dash: [4, 3.5])
        )

        // 矢量指针箭头置于飞线中段
        let cursorTip = CGPoint(x: (start.x + end.x) / 2 + 4, y: min(start.y, end.y) - 6)
        var cursor = Path()
        cursor.move(to: cursorTip)
        cursor.addLine(to: CGPoint(x: cursorTip.x - 3, y: cursorTip.y + 11))
        cursor.addLine(to: CGPoint(x: cursorTip.x + 1.2, y: cursorTip.y + 8.5))
        cursor.addLine(to: CGPoint(x: cursorTip.x + 5.5, y: cursorTip.y + 10.5))
        cursor.closeSubpath()
        context.fill(cursor, with: .color(PulsePalette.primaryText))
        context.stroke(cursor, with: .color(PulsePalette.sky.opacity(0.85)), lineWidth: 0.9)
    }

    private func drawHoverRipples(
        in context: inout GraphicsContext,
        origin: CGPoint,
        spread: CGFloat
    ) {
        let radii: [(CGFloat, Double)] = [
            (22 * spread, 0.52),
            (30 * spread, 0.28),
        ]
        for (radius, alpha) in radii {
            var arc = Path()
            arc.addArc(
                center: origin,
                radius: radius,
                startAngle: .degrees(24),
                endAngle: .degrees(156),
                clockwise: false
            )
            context.stroke(
                arc,
                with: .color(PulsePalette.sky.opacity(alpha)),
                style: StrokeStyle(lineWidth: 1.15, lineCap: .round)
            )
        }
    }
}

private struct SchematicIslandPill: View {
    let isPinned: Bool
    let hoverEnabled: Bool
    let accent: Color

    var body: some View {
        let width: CGFloat = isPinned ? 48 : 34
        let height: CGFloat = isPinned ? 27 : 9

        ZStack(alignment: .top) {
            RoundedRectangle(cornerRadius: isPinned ? 7 : 4.5, style: .continuous)
                .fill(Color.black)
                .overlay(
                    RoundedRectangle(cornerRadius: isPinned ? 7 : 4.5, style: .continuous)
                        .stroke(accent.opacity(0.88), lineWidth: 1.2)
                )

            if isPinned {
                VStack(alignment: .leading, spacing: 3.5) {
                    HStack(spacing: 4) {
                        Circle()
                            .fill(PulsePalette.emerald)
                            .frame(width: 4, height: 4)
                        RoundedRectangle(cornerRadius: 1, style: .continuous)
                            .fill(Color.white.opacity(0.55))
                            .frame(width: 22, height: 2.5)
                        Spacer(minLength: 0)
                        Circle()
                            .fill(accent)
                            .frame(width: 3.5, height: 3.5)
                    }
                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(Color.white.opacity(0.16))
                        .frame(height: 6)
                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(Color.white.opacity(0.10))
                        .frame(width: 28, height: 4)
                }
                .padding(.horizontal, 5)
                .padding(.top, 5)
            } else {
                HStack(spacing: 3) {
                    Circle()
                        .fill(PulsePalette.emerald)
                        .frame(width: 3.5, height: 3.5)
                    Spacer(minLength: 0)
                    Circle()
                        .fill(hoverEnabled ? PulsePalette.sky : Color.white.opacity(0.45))
                        .frame(width: 3.5, height: 3.5)
                }
                .padding(.horizontal, 5)
                .frame(height: height)
            }
        }
        .frame(width: width, height: height)
    }
}

// MARK: - Tab 2: 提醒与微展解剖级矢量图

struct NotificationAnatomySchematicBanner: View {
    let completionPeekEnabled: Bool
    let completionPeekDurationPreset: PeekDurationPreset
    let autoExpandOnApproval: Bool
    let alertBannerEnabled: Bool
    let alertBannerDurationPreset: AlertDurationPreset

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var durationProgress: CGFloat {
        switch completionPeekDurationPreset {
        case .brief: return 0.12
        case .standard: return 0.50
        case .lingering: return 0.88
        }
    }

    private var alertDurationLabel: String {
        "\(Int(alertBannerDurationPreset.seconds))s"
    }

    var body: some View {
        VigilSchematicFrame {
            GeometryReader { geo in
                let midX = geo.size.width / 2
                let leftWingX = max(72, midX - 168)
                let rightWingX = min(geo.size.width - 72, midX + 168)

                ZStack(alignment: .topLeading) {
                    // 连接线与时序标尺矢量层
                    Canvas { context, _ in
                        // 左翼连接线：授权自动弹开
                        var leftTrace = Path()
                        leftTrace.move(to: CGPoint(x: midX - 74, y: 14))
                        leftTrace.addLine(to: CGPoint(x: leftWingX + 26, y: 14))
                        leftTrace.addCurve(
                            to: CGPoint(x: leftWingX, y: 42),
                            control1: CGPoint(x: leftWingX + 6, y: 14),
                            control2: CGPoint(x: leftWingX, y: 24)
                        )
                        context.stroke(
                            leftTrace,
                            with: .color(
                                autoExpandOnApproval
                                    ? PulsePalette.amber.opacity(0.65)
                                    : Color.white.opacity(0.16)
                            ),
                            style: StrokeStyle(
                                lineWidth: 1.2,
                                lineCap: .round,
                                dash: autoExpandOnApproval ? [] : [3.5, 3.5]
                            )
                        )

                        // 右翼连接线：异常主动冒泡
                        var rightTrace = Path()
                        rightTrace.move(to: CGPoint(x: midX + 74, y: 14))
                        rightTrace.addLine(to: CGPoint(x: rightWingX - 26, y: 14))
                        rightTrace.addCurve(
                            to: CGPoint(x: rightWingX, y: 42),
                            control1: CGPoint(x: rightWingX - 6, y: 14),
                            control2: CGPoint(x: rightWingX, y: 24)
                        )
                        context.stroke(
                            rightTrace,
                            with: .color(
                                alertBannerEnabled
                                    ? PulsePalette.coral.opacity(0.65)
                                    : Color.white.opacity(0.16)
                            ),
                            style: StrokeStyle(
                                lineWidth: 1.2,
                                lineCap: .round,
                                dash: alertBannerEnabled ? [] : [3.5, 3.5]
                            )
                        )
                    }

                    // 左翼节点：待确认授权自动弹开
                    VStack(spacing: 5) {
                        ZStack {
                            Circle()
                                .fill(autoExpandOnApproval ? PulsePalette.amber.opacity(0.16) : Color.white.opacity(0.04))
                                .frame(width: 30, height: 30)
                                .overlay(
                                    Circle()
                                        .stroke(
                                            autoExpandOnApproval ? PulsePalette.amber.opacity(0.70) : Color.white.opacity(0.16),
                                            lineWidth: 1.2
                                        )
                                )
                            Image(systemName: autoExpandOnApproval ? "checkmark.shield.fill" : "shield.slash")
                                .font(VigilSettingsTypography.controlStrong)
                                .foregroundStyle(autoExpandOnApproval ? PulsePalette.amber : Color.white.opacity(0.32))
                        }
                        Text(autoExpandOnApproval ? "授权自动弹开" : "仅岛底胶囊")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(autoExpandOnApproval ? PulsePalette.amber.opacity(0.92) : Color.white.opacity(0.38))
                    }
                    .position(x: leftWingX, y: 66)

                    // 右翼节点：异常主动冒泡
                    VStack(spacing: 5) {
                        ZStack {
                            Circle()
                                .fill(alertBannerEnabled ? PulsePalette.coral.opacity(0.16) : Color.white.opacity(0.04))
                                .frame(width: 30, height: 30)
                                .overlay(
                                    Circle()
                                        .stroke(
                                            alertBannerEnabled ? PulsePalette.coral.opacity(0.72) : Color.white.opacity(0.16),
                                            lineWidth: 1.2
                                        )
                                )
                            Image(systemName: alertBannerEnabled ? "exclamationmark.triangle.fill" : "bell.slash")
                                .font(VigilSettingsTypography.controlStrong)
                                .foregroundStyle(alertBannerEnabled ? PulsePalette.coral : Color.white.opacity(0.32))
                        }
                        Text(alertBannerEnabled ? "异常冒泡 · \(alertDurationLabel)" : "异常冒泡关闭")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(alertBannerEnabled ? PulsePalette.coral.opacity(0.92) : Color.white.opacity(0.38))
                    }
                    .position(x: rightWingX, y: 66)

                    // 中央顶边刘海剖面 + 微展托盘 + 时序标尺
                    VStack(spacing: 0) {
                        // 刘海本体
                        ZStack {
                            NotchShape(topEarWidth: 6, bottomRadius: 10)
                                .fill(Color.black)
                                .overlay(
                                    NotchShape(topEarWidth: 6, bottomRadius: 10)
                                        .stroke(Color.white.opacity(0.18), lineWidth: 1)
                                )
                            HStack(spacing: 0) {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(PulsePalette.emerald)
                                        .frame(width: 5.5, height: 5.5)
                                    Image(systemName: "sparkle")
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(PulsePalette.sky)
                                }
                                Spacer()
                                Text("2")
                                    .font(.system(size: 10, weight: .bold, design: .rounded))
                                    .foregroundStyle(Color.white.opacity(0.88))
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(Capsule().fill(Color.white.opacity(0.14)))
                            }
                            .padding(.horizontal, 14)
                        }
                        .frame(width: 146, height: 24)

                        // 完成微展托盘
                        HStack(spacing: 7) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(
                                    completionPeekEnabled ? PulsePalette.emerald : Color.white.opacity(0.24)
                                )
                            RoundedRectangle(cornerRadius: 2, style: .continuous)
                                .fill(
                                    completionPeekEnabled
                                        ? Color.white.opacity(0.68)
                                        : Color.white.opacity(0.16)
                                )
                                .frame(width: 64, height: 4)
                            Spacer(minLength: 0)
                            Text("余 1")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(
                                    completionPeekEnabled ? PulsePalette.sky : Color.white.opacity(0.26)
                                )
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(
                                    Capsule()
                                        .fill(
                                            completionPeekEnabled
                                                ? PulsePalette.sky.opacity(0.15)
                                                : Color.white.opacity(0.05)
                                        )
                                )
                        }
                        .padding(.horizontal, 10)
                        .frame(width: 158, height: 25)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(completionPeekEnabled ? Color.black.opacity(0.84) : Color.white.opacity(0.02))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .stroke(
                                            completionPeekEnabled
                                                ? PulsePalette.emerald.opacity(0.45)
                                                : Color.white.opacity(0.14),
                                            style: StrokeStyle(
                                                lineWidth: 1,
                                                dash: completionPeekEnabled ? [] : [3.5, 3]
                                            )
                                        )
                                )
                        )
                        .padding(.top, 5)
                        .opacity(completionPeekEnabled ? 1.0 : 0.55)

                        // 时序标尺：1.2s · 1.85s · 3.0s
                        VStack(spacing: 4) {
                            ZStack(alignment: .leading) {
                                Capsule()
                                    .fill(Color.white.opacity(0.10))
                                    .frame(width: 158, height: 3)

                                Capsule()
                                    .fill(
                                        completionPeekEnabled
                                            ? PulsePalette.emerald.opacity(0.75)
                                            : Color.white.opacity(0.16)
                                    )
                                    .frame(width: max(12, 158 * durationProgress), height: 3)

                                Circle()
                                    .fill(completionPeekEnabled ? PulsePalette.emerald : Color.white.opacity(0.32))
                                    .frame(width: 8, height: 8)
                                    .overlay(
                                        Circle()
                                            .stroke(Color.black.opacity(0.6), lineWidth: 1.5)
                                    )
                                    .offset(x: 158 * durationProgress - 4)
                            }
                            .frame(width: 158, height: 10)

                            HStack {
                                Text("1.2s")
                                    .foregroundStyle(
                                        completionPeekEnabled && completionPeekDurationPreset == .brief
                                            ? PulsePalette.emerald
                                            : Color.white.opacity(0.42)
                                    )
                                Spacer()
                                Text("1.85s")
                                    .foregroundStyle(
                                        completionPeekEnabled && completionPeekDurationPreset == .standard
                                            ? PulsePalette.emerald
                                            : Color.white.opacity(0.42)
                                    )
                                Spacer()
                                Text("3.0s")
                                    .foregroundStyle(
                                        completionPeekEnabled && completionPeekDurationPreset == .lingering
                                            ? PulsePalette.emerald
                                            : Color.white.opacity(0.42)
                                    )
                            }
                            .font(VigilSettingsTypography.codeMedium)
                            .frame(width: 158)
                        }
                        .padding(.top, 12)
                    }
                    .frame(width: 180)
                    .position(x: midX, y: 54)
                }
            }
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: completionPeekEnabled
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: completionPeekDurationPreset
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: autoExpandOnApproval
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: alertBannerEnabled
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: alertBannerDurationPreset
            )
        }
    }
}

// MARK: - Tab 3: 自动化守护时序与回路矢量图

struct AutomationCircuitSchematicBanner: View {
    let restorePanelAfterBackgroundApproval: Bool
    let autoRetryEnabled: Bool
    let autoRetryLimitPreset: AutoRetryLimitPreset

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let stepLabels = ["2.5s", "8s", "18s", "36s", "60s"]

    var body: some View {
        VigilSchematicFrame {
            HStack(spacing: 0) {
                // 左半幅：会话面板无感回切回路
                leftCircuitHalf
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                Rectangle()
                    .fill(Color.white.opacity(0.07))
                    .frame(width: 1)
                    .padding(.vertical, 16)

                // 右半幅：指数退避重试脉冲阶梯
                rightRetryHalf
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: restorePanelAfterBackgroundApproval
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: autoRetryEnabled
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.14)
                    : .spring(response: 0.28, dampingFraction: 0.80),
                value: autoRetryLimitPreset
            )
        }
    }

    private var leftCircuitHalf: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let midX = w / 2
            let nodeAX = midX - 66
            let nodeBX = midX + 66
            let nodeY: CGFloat = 46

            ZStack(alignment: .topLeading) {
                Canvas { context, _ in
                    // 前向连线 A -> B
                    var forward = Path()
                    forward.move(to: CGPoint(x: nodeAX + 34, y: nodeY))
                    forward.addLine(to: CGPoint(x: nodeBX - 36, y: nodeY))
                    context.stroke(
                        forward,
                        with: .color(Color.white.opacity(0.38)),
                        style: StrokeStyle(lineWidth: 1.3, lineCap: .round)
                    )
                    drawArrowHead(
                        in: &context,
                        tip: CGPoint(x: nodeBX - 34, y: nodeY),
                        angle: 0,
                        color: Color.white.opacity(0.55)
                    )

                    // 下方回切弧 B -> A
                    if restorePanelAfterBackgroundApproval {
                        var loop = Path()
                        loop.move(to: CGPoint(x: nodeBX, y: nodeY + 17))
                        loop.addCurve(
                            to: CGPoint(x: nodeAX, y: nodeY + 18),
                            control1: CGPoint(x: nodeBX - 12, y: nodeY + 46),
                            control2: CGPoint(x: nodeAX + 12, y: nodeY + 46)
                        )
                        context.stroke(
                            loop,
                            with: .linearGradient(
                                Gradient(colors: [PulsePalette.emerald, PulsePalette.sky]),
                                startPoint: CGPoint(x: nodeBX, y: nodeY + 28),
                                endPoint: CGPoint(x: nodeAX, y: nodeY + 28)
                            ),
                            style: StrokeStyle(lineWidth: 1.6, lineCap: .round)
                        )
                        drawArrowHead(
                            in: &context,
                            tip: CGPoint(x: nodeAX, y: nodeY + 18),
                            angle: -.pi * 0.62,
                            color: PulsePalette.sky
                        )
                    } else {
                        var brokenLeft = Path()
                        brokenLeft.move(to: CGPoint(x: nodeBX, y: nodeY + 17))
                        brokenLeft.addQuadCurve(
                            to: CGPoint(x: midX + 12, y: nodeY + 35),
                            control: CGPoint(x: nodeBX - 10, y: nodeY + 35)
                        )
                        var brokenRight = Path()
                        brokenRight.move(to: CGPoint(x: midX - 12, y: nodeY + 35))
                        brokenRight.addQuadCurve(
                            to: CGPoint(x: nodeAX, y: nodeY + 20),
                            control: CGPoint(x: nodeAX + 10, y: nodeY + 35)
                        )
                        let dash = StrokeStyle(lineWidth: 1.2, lineCap: .round, dash: [3.5, 3.5])
                        context.stroke(brokenLeft, with: .color(Color.white.opacity(0.20)), style: dash)
                        context.stroke(brokenRight, with: .color(Color.white.opacity(0.20)), style: dash)
                    }
                }

                // 节点 A
                HStack(spacing: 4) {
                    Circle()
                        .fill(restorePanelAfterBackgroundApproval ? PulsePalette.sky : Color.white.opacity(0.45))
                        .frame(width: 5, height: 5)
                    Text("面板 A")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(Color.white.opacity(0.90))
                }
                .frame(width: 64, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.white.opacity(0.06))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(
                                    restorePanelAfterBackgroundApproval
                                        ? PulsePalette.sky.opacity(0.65)
                                        : Color.white.opacity(0.16),
                                    lineWidth: 1.15
                                )
                        )
                )
                .position(x: nodeAX, y: nodeY)

                // 节点 B
                HStack(spacing: 4) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.emerald)
                    Text("授权 B")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(Color.white.opacity(0.90))
                }
                .frame(width: 64, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.white.opacity(0.06))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(PulsePalette.emerald.opacity(0.42), lineWidth: 1.1)
                        )
                )
                .position(x: nodeBX, y: nodeY)

                Text(restorePanelAfterBackgroundApproval ? "放行后自动回切面板 A" : "停留在授权目标窗口")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(
                        restorePanelAfterBackgroundApproval
                            ? PulsePalette.sky.opacity(0.92)
                            : Color.white.opacity(0.45)
                    )
                    .frame(width: w)
                    .position(x: midX, y: 100)
            }
        }
    }

    private var rightRetryHalf: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let midX = w / 2
            let startX: CGFloat = 34
            let endX: CGFloat = w - 38
            let baselineY: CGFloat = 68
            let activeCount = autoRetryEnabled ? autoRetryLimitPreset.rawValue : 0
            let stepSpan = (endX - startX) / 5.0
            let gateX = min(w - 20, startX + stepSpan * CGFloat(activeCount))

            ZStack(alignment: .topLeading) {
                Canvas { context, _ in
                    // 静息基线
                    var base = Path()
                    base.move(to: CGPoint(x: startX - 10, y: baselineY))
                    base.addLine(to: CGPoint(x: endX + 12, y: baselineY))
                    context.stroke(
                        base,
                        with: .color(Color.white.opacity(0.14)),
                        lineWidth: 1
                    )

                    if autoRetryEnabled {
                        var gate = Path()
                        gate.move(to: CGPoint(x: gateX, y: 28))
                        gate.addLine(to: CGPoint(x: gateX, y: baselineY + 3))
                        context.stroke(
                            gate,
                            with: .color(PulsePalette.amber.opacity(0.45)),
                            style: StrokeStyle(lineWidth: 1, lineCap: .round, dash: [3, 3])
                        )
                    }

                    // 5 阶脉冲波峰
                    for idx in 0..<5 {
                        let stationNumber = idx + 1
                        let cx = startX + stepSpan * (CGFloat(idx) + 0.5)
                        let isLit = stationNumber <= activeCount
                        let peakHeight: CGFloat = autoRetryEnabled
                            ? (isLit ? (18 + CGFloat(idx) * 5.0) : 10)
                            : 1.5

                        var spike = Path()
                        spike.move(to: CGPoint(x: cx - 10, y: baselineY))
                        spike.addLine(to: CGPoint(x: cx - 4, y: baselineY))
                        spike.addLine(to: CGPoint(x: cx, y: baselineY - peakHeight))
                        spike.addLine(to: CGPoint(x: cx + 4, y: baselineY))
                        spike.addLine(to: CGPoint(x: cx + 10, y: baselineY))

                        let strokeColor: Color = {
                            guard autoRetryEnabled else { return Color.white.opacity(0.22) }
                            return isLit ? PulsePalette.emerald : Color.white.opacity(0.18)
                        }()

                        context.stroke(
                            spike,
                            with: .color(strokeColor),
                            style: StrokeStyle(lineWidth: isLit ? 1.7 : 1.1, lineCap: .round, lineJoin: .round)
                        )

                        if autoRetryEnabled {
                            let dotRect = CGRect(
                                x: cx - 2.5,
                                y: baselineY - peakHeight - 2.5,
                                width: 5,
                                height: 5
                            )
                            context.fill(
                                Path(ellipseIn: dotRect),
                                with: .color(isLit ? PulsePalette.sky : Color.white.opacity(0.20))
                            )
                        }
                    }
                }

                // 阶梯时间刻度标签
                ForEach(0..<5, id: \.self) { idx in
                    let stationNumber = idx + 1
                    let cx = startX + stepSpan * (CGFloat(idx) + 0.5)
                    let isLit = autoRetryEnabled && stationNumber <= activeCount

                    Text(stepLabels[idx])
                        .font(VigilSettingsTypography.codeMedium)
                        .foregroundStyle(isLit ? Color.white.opacity(0.84) : Color.white.opacity(0.30))
                        .position(x: cx, y: 80)
                }

                // 熔断护盾图标定位在当前上限节点后方
                if autoRetryEnabled {
                    Image(systemName: "shield.lefthalf.filled")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.amber)
                        .position(x: gateX, y: 19)
                }

                Text(autoRetryEnabled ? "退避重试上限 \(autoRetryLimitPreset.rawValue) 次后熔断" : "已关闭自动重试 · 静息待命")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(
                        autoRetryEnabled ? PulsePalette.emerald.opacity(0.92) : Color.white.opacity(0.45)
                    )
                    .frame(width: w)
                    .position(x: midX, y: 100)
            }
        }
    }

    private func drawArrowHead(
        in context: inout GraphicsContext,
        tip: CGPoint,
        angle: CGFloat,
        color: Color
    ) {
        let len: CGFloat = 5.5
        let spread: CGFloat = 0.48
        var head = Path()
        head.move(to: CGPoint(
            x: tip.x - len * cos(angle - spread),
            y: tip.y - len * sin(angle - spread)
        ))
        head.addLine(to: tip)
        head.addLine(to: CGPoint(
            x: tip.x - len * cos(angle + spread),
            y: tip.y - len * sin(angle + spread)
        ))
        context.stroke(head, with: .color(color), style: StrokeStyle(lineWidth: 1.4, lineCap: .round, lineJoin: .round))
    }
}

// MARK: - Tab 4: 连接与权限实时链路拓扑矢量图

struct TelemetryTopologySchematicBanner: View {
    let isConnected: Bool
    let isAccessibilityTrusted: Bool
    let activeSessionCount: Int

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilSettingsWindowVisible) private var settingsWindowVisible

    private var isPaused: Bool {
        !settingsWindowVisible || reduceMotion || (!isConnected && !isAccessibilityTrusted)
    }

    var body: some View {
        VigilSchematicFrame {
            GeometryReader { geo in
                let w = geo.size.width
                let margin: CGFloat = 68
                let usableW = max(120, w - margin * 2)
                let xs: [CGFloat] = [
                    margin,
                    margin + usableW / 3.0,
                    margin + usableW * 2.0 / 3.0,
                    w - margin,
                ]
                let nodeY: CGFloat = 45

                ZStack(alignment: .topLeading) {
                    TimelineView(
                        .animation(
                            minimumInterval: 1.0 / 30.0,
                            paused: isPaused
                        )
                    ) { timeline in
                        let phase = isPaused
                            ? 0.0
                            : timeline.date.timeIntervalSinceReferenceDate
                                .truncatingRemainder(dividingBy: 1.6) / 1.6

                        Canvas { context, _ in
                            drawLinkSegment(
                                in: &context,
                                fromX: xs[0] + 22,
                                toX: xs[1] - 22,
                                y: nodeY,
                                active: isConnected,
                                phase: phase,
                                showPulseDot: !isPaused
                            )
                            drawLinkSegment(
                                in: &context,
                                fromX: xs[1] + 22,
                                toX: xs[2] - 22,
                                y: nodeY,
                                active: isConnected,
                                phase: (phase + 0.33).truncatingRemainder(dividingBy: 1.0),
                                showPulseDot: !isPaused
                            )
                            drawLinkSegment(
                                in: &context,
                                fromX: xs[2] + 22,
                                toX: xs[3] - 22,
                                y: nodeY,
                                active: isAccessibilityTrusted,
                                phase: (phase + 0.66).truncatingRemainder(dividingBy: 1.0),
                                showPulseDot: !isPaused
                            )
                        }
                    }

                    topologyNode(
                        icon: "terminal",
                        label: "Coding Agent",
                        active: isConnected,
                        tint: PulsePalette.sky,
                        x: xs[0],
                        iconCenterY: nodeY
                    )

                    topologyNode(
                        icon: "cable.connector",
                        label: "Unix Socket",
                        active: isConnected,
                        tint: PulsePalette.emerald,
                        x: xs[1],
                        iconCenterY: nodeY
                    )

                    topologyNode(
                        icon: "waveform.path.ecg",
                        label: "Vigil 内核",
                        active: isConnected,
                        tint: PulsePalette.emerald,
                        x: xs[2],
                        iconCenterY: nodeY
                    )

                    topologyNode(
                        icon: isAccessibilityTrusted ? "hand.raised.app.fill" : "hand.raised.app",
                        label: "辅助功能 AX",
                        active: isAccessibilityTrusted,
                        tint: isAccessibilityTrusted ? PulsePalette.emerald : PulsePalette.amber,
                        warningRing: !isAccessibilityTrusted,
                        x: xs[3],
                        iconCenterY: nodeY
                    )

                    Text(topologyStatusCaption)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: w)
                        .position(x: w / 2, y: 100)
                }
            }
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.16)
                    : .spring(response: 0.30, dampingFraction: 0.80),
                value: isConnected
            )
            .animation(
                reduceMotion
                    ? .easeOut(duration: 0.16)
                    : .spring(response: 0.30, dampingFraction: 0.80),
                value: isAccessibilityTrusted
            )
        }
    }

    private var topologyStatusCaption: String {
        let socketText = isConnected ? "Socket 已连通（\(activeSessionCount) 个活跃会话）" : "Socket 重连中"
        let axText = isAccessibilityTrusted ? "AX 已授权" : "AX 待系统授权"
        return "\(socketText)  ·  \(axText)"
    }

    @ViewBuilder
    private func topologyNode(
        icon: String,
        label: String,
        active: Bool,
        tint: Color,
        warningRing: Bool = false,
        x: CGFloat,
        iconCenterY: CGFloat
    ) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(active ? tint.opacity(0.14) : Color.white.opacity(0.04))
                .frame(width: 36, height: 36)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(
                            warningRing
                                ? PulsePalette.amber.opacity(0.75)
                                : (active ? tint.opacity(0.62) : Color.white.opacity(0.16)),
                            style: StrokeStyle(
                                lineWidth: 1.2,
                                dash: warningRing ? [3.5, 2.5] : []
                            )
                        )
                )
            Image(systemName: icon)
                .font(VigilSettingsTypography.cardTitle)
                .foregroundStyle(active || warningRing ? tint : Color.white.opacity(0.38))
        }
        .position(x: x, y: iconCenterY)

        Text(label)
            .font(VigilSettingsTypography.captionMedium)
            .foregroundStyle(Color.white.opacity(active ? 0.84 : 0.56))
            .lineLimit(1)
            .position(x: x, y: iconCenterY + 29)
    }

    private func drawLinkSegment(
        in context: inout GraphicsContext,
        fromX: CGFloat,
        toX: CGFloat,
        y: CGFloat,
        active: Bool,
        phase: Double,
        showPulseDot: Bool
    ) {
        guard toX > fromX else { return }
        var line = Path()
        line.move(to: CGPoint(x: fromX, y: y))
        line.addLine(to: CGPoint(x: toX, y: y))

        if active {
            context.stroke(
                line,
                with: .color(PulsePalette.emerald.opacity(0.65)),
                style: StrokeStyle(lineWidth: 1.6, lineCap: .round)
            )
            if showPulseDot {
                let dotX = fromX + (toX - fromX) * CGFloat(phase)
                let haloRect = CGRect(x: dotX - 4.5, y: y - 4.5, width: 9, height: 9)
                context.fill(Path(ellipseIn: haloRect), with: .color(PulsePalette.emerald.opacity(0.28)))
                let dotRect = CGRect(x: dotX - 2.2, y: y - 2.2, width: 4.4, height: 4.4)
                context.fill(Path(ellipseIn: dotRect), with: .color(PulsePalette.primaryText))
            }
        } else {
            context.stroke(
                line,
                with: .color(PulsePalette.amber.opacity(0.55)),
                style: StrokeStyle(lineWidth: 1.2, lineCap: .round, dash: [4, 3.5])
            )
        }
    }
}
