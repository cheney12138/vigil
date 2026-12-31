import AppKit
import ImageIO
import SwiftUI

// ============================================================================
// SettingsSchematics — Vigil 设置面板定制矢量图谱与品牌铭牌
//
// 严格遵循 macOS 26 渲染红线（不使用 `.blur(...)` 与 `.compositingGroup()`）。
// ============================================================================

// MARK: - 共享品牌图标资源与高保真绘制

enum VigilBrandIconAsset {
    static let maxIconPixelSize: Int = 256
    static let image: NSImage? = loadBrandIcon()

    internal static func loadDownsampledImage(
        from url: URL,
        maxPixelSize: Int = maxIconPixelSize
    ) -> NSImage? {
        guard let source = CGImageSourceCreateWithURL(
            url as CFURL,
            [kCGImageSourceShouldCache: false] as CFDictionary
        ) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return nil
        }
        return NSImage(cgImage: cgImage, size: NSSize(width: 128, height: 128))
    }

    private static func loadBrandIcon() -> NSImage? {
        if let url = Bundle.main.url(forResource: "app_icon_ui", withExtension: "png") {
            if let downsampled = loadDownsampledImage(from: url) {
                return downsampled
            }
            if let image = NSImage(contentsOf: url) {
                return image
            }
        }
        if let url = Bundle.main.url(forResource: "AppIcon", withExtension: "icns") {
            if let downsampled = loadDownsampledImage(from: url) {
                return downsampled
            }
            if let image = NSImage(contentsOf: url) {
                return image
            }
        }
        // SwiftPM 测试 / 无 .app bundle 时的源码相对路径兜底
        let fallbackURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // Settings
            .deletingLastPathComponent() // Views
            .deletingLastPathComponent() // AgentPulseNotch
            .deletingLastPathComponent() // Sources
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Resources/app_icon_ui.png")
        if let downsampled = loadDownsampledImage(from: fallbackURL) {
            return downsampled
        }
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

// MARK: - 左侧栏品牌铭牌（纯大字标建筑感 · Avenir Next Bold + 翠绿生命点 + 精密微心电基线）

struct VigilSidebarBrandHeader: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .lastTextBaseline, spacing: 5) {
                Text("VIGIL")
                    .font(.custom("AvenirNext-Bold", size: 24))
                    .tracking(1.5)
                    .foregroundStyle(Color.white.opacity(0.96))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)

                Circle()
                    .fill(PulsePalette.emerald)
                    .frame(width: 5.5, height: 5.5)
                    .offset(y: -1.5)
            }

            Text("Agent 心电监护仪")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Color.white.opacity(0.56))
                .lineLimit(1)
                .padding(.top, 3)

            VigilSidebarEcgBaseline()
                .frame(maxWidth: .infinity)
                .frame(height: 18)
                .padding(.top, 10)
                .allowsHitTesting(false)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 侧栏品牌区底部精密微心电基线（纯 Canvas 静态几何绘制，零 `.blur` / 零 `.compositingGroup()` / 零空闲 CPU）。
private struct VigilSidebarEcgBaseline: View {
    var body: some View {
        Canvas(opaque: false, colorMode: .nonLinear, rendersAsynchronously: false) { context, size in
            let w = max(60, size.width)
            let h = max(14, size.height)
            let baseY = h * 0.70

            // R 波峰处极克制翠绿微晕（纯径向渐变，零 .blur）
            let peakX = w * 0.215
            let peakY = baseY - 6.5
            context.drawLayer { layer in
                layer.translateBy(x: peakX, y: peakY)
                layer.scaleBy(x: 1.0, y: 0.42)
                let radius: CGFloat = 24
                layer.fill(
                    Path(ellipseIn: CGRect(x: -radius, y: -radius, width: radius * 2, height: radius * 2)),
                    with: .radialGradient(
                        Gradient(stops: [
                            .init(color: PulsePalette.emerald.opacity(0.16), location: 0.0),
                            .init(color: PulsePalette.emerald.opacity(0.05), location: 0.45),
                            .init(color: Color.clear, location: 1.0)
                        ]),
                        center: .zero,
                        startRadius: 0,
                        endRadius: radius
                    )
                )
            }

            // 单周期高精度 P-QRS-T 波形 + 向右渐隐基线
            var path = Path()
            path.move(to: CGPoint(x: 0, y: baseY))
            path.addLine(to: CGPoint(x: w * 0.10, y: baseY))
            // P 波柔弧
            path.addQuadCurve(
                to: CGPoint(x: w * 0.155, y: baseY),
                control: CGPoint(x: w * 0.128, y: baseY - 2.6)
            )
            path.addLine(to: CGPoint(x: w * 0.175, y: baseY))
            // Q-R-S 锐利主波
            path.addLine(to: CGPoint(x: w * 0.190, y: baseY + 2.0))
            path.addLine(to: CGPoint(x: peakX, y: max(2.0, baseY - 10.2)))
            path.addLine(to: CGPoint(x: w * 0.242, y: min(h - 1.2, baseY + 3.4)))
            path.addLine(to: CGPoint(x: w * 0.264, y: baseY))
            // T 波缓回落
            path.addQuadCurve(
                to: CGPoint(x: w * 0.340, y: baseY),
                control: CGPoint(x: w * 0.302, y: baseY - 3.8)
            )
            path.addLine(to: CGPoint(x: w, y: baseY))

            let strokeShading = GraphicsContext.Shading.linearGradient(
                Gradient(stops: [
                    .init(color: Color.white.opacity(0.14), location: 0.00),
                    .init(color: PulsePalette.emerald.opacity(0.62), location: 0.14),
                    .init(color: PulsePalette.emerald.opacity(0.95), location: 0.22),
                    .init(color: PulsePalette.emerald.opacity(0.42), location: 0.34),
                    .init(color: Color.white.opacity(0.12), location: 0.58),
                    .init(color: Color.white.opacity(0.0), location: 1.00)
                ]),
                startPoint: CGPoint(x: 0, y: baseY),
                endPoint: CGPoint(x: w, y: baseY)
            )

            context.stroke(
                path,
                with: strokeShading,
                style: StrokeStyle(lineWidth: 1.25, lineCap: .round, lineJoin: .round)
            )
        }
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
        if isPaused {
            ecgCanvas(time: 1.4)
        } else {
            TimelineView(.animation(minimumInterval: 1.0 / 60.0)) { timeline in
                ecgCanvas(time: timeline.date.timeIntervalSinceReferenceDate)
            }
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
            // 纯净精密深底板（零 .blur，保留锐利对比衬托动态心电波）
            VigilSettingsTheme.schematicBackground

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
                    .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: isIconHovered)
                    .onHover { hovering in
                        isIconHovered = hovering
                    }

                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("Vigil")
                        .font(VigilSettingsTypography.pageTitle)
                        .foregroundStyle(VigilSettingsTheme.pageTitle)

                    Text(versionText)
                        .font(VigilSettingsTypography.codeMedium)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.top, heroTopPadding)
            .padding(.bottom, 26)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color.white.opacity(0.08), lineWidth: 1)
        )
    }
}

// MARK: - 精密仪器网格底板

private struct VigilSchematicFrame<Content: View>: View {
    var height: CGFloat = 116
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
        .frame(height: height)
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
    var formFactor: WindowFormFactor = .notch
    var expandGesture: FloatingBarExpandGesture = .doubleClick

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
        VigilSchematicFrame(height: 84) {
            Group {
                if formFactor == .floatingWindow {
                    floatingWindowSchematic
                } else {
                    notchSchematic
                }
            }
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: formFactor
            )
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: expandGesture
            )
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: placementMode
            )
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: isPinned
            )
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: hoverToExpandEnabled
            )
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: hoverDelayPreset
            )
        }
    }

    private var notchSchematic: some View {
        GeometryReader { geo in
            let midX = geo.size.width / 2
            let leftCenterX = midX - 96
            let rightCenterX = midX + 96
            let leftTopY: CGFloat = 10
            let rightTopY: CGFloat = 8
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
                            from: CGPoint(x: leftCenterX + 16, y: leftTopY + 24),
                            to: CGPoint(x: rightCenterX - 22, y: rightTopY + 13)
                        )
                    }

                    if hoverToExpandEnabled {
                        drawHoverRipples(
                            in: &context,
                            origin: CGPoint(x: islandX, y: islandTopY + (isPinned ? 12 : 5)),
                            spread: hoverSpreadFactor
                        )
                    }
                }

                // 显示器底部标签
                Text("内建刘海屏")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(
                        Color.white.opacity(placementMode == .builtInNotch || placementMode == .followMouse ? 0.72 : 0.48)
                    )
                    .frame(width: 112)
                    .position(x: leftCenterX, y: 73)

                Text(placementMode == .primaryDisplay ? "主显示器 · 已锁定" : "外接显示器")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(
                        Color.white.opacity(placementMode != .builtInNotch ? 0.72 : 0.48)
                    )
                    .frame(width: 124)
                    .position(x: rightCenterX, y: 73)

                // 实时弹簧迁移的灵动岛矢量胶囊
                SchematicIslandPill(
                    isPinned: isPinned,
                    hoverEnabled: hoverToExpandEnabled,
                    accent: placementMode == .builtInNotch ? PulsePalette.emerald : PulsePalette.sky
                )
                .position(
                    x: islandX,
                    y: islandTopY + (isPinned ? 13 : 4.5)
                )
            }
        }
    }

    private var floatingWindowSchematic: some View {
        GeometryReader { geo in
            let midX = geo.size.width / 2
            let monitorW: CGFloat = 186
            let monitorH: CGFloat = 58
            let monitorTopY: CGFloat = 8
            let barCenterY: CGFloat = monitorTopY + 17
            let expandedCenterY: CGFloat = monitorTopY + 42

            ZStack(alignment: .topLeading) {
                Canvas { context, _ in
                    let screenRect = CGRect(
                        x: midX - monitorW / 2,
                        y: monitorTopY,
                        width: monitorW,
                        height: monitorH
                    )
                    let screenPath = Path(roundedRect: screenRect, cornerRadius: 6)
                    context.fill(screenPath, with: .color(Color.white.opacity(0.025)))
                    context.stroke(
                        screenPath,
                        with: .color(Color.white.opacity(0.28)),
                        lineWidth: 1.15
                    )

                    // 顶部系统菜单栏细带（表明悬浮窗不遮挡菜单栏）
                    let menuBarRect = CGRect(
                        x: screenRect.minX + 1.5,
                        y: screenRect.minY + 1.5,
                        width: monitorW - 3,
                        height: 6
                    )
                    context.fill(
                        Path(roundedRect: menuBarRect, cornerRadius: 2.5),
                        with: .color(Color.white.opacity(0.06))
                    )

                    // 底座
                    let neck = CGRect(x: midX - 6, y: monitorTopY + monitorH, width: 12, height: 5)
                    context.fill(Path(neck), with: .color(Color.white.opacity(0.16)))
                    let foot = CGRect(x: midX - 22, y: monitorTopY + monitorH + 5, width: 44, height: 2.2)
                    context.fill(
                        Path(roundedRect: foot, cornerRadius: 1.1),
                        with: .color(Color.white.opacity(0.22))
                    )

                    // 左侧引线：静默长条 · 34pt
                    var barLeader = Path()
                    barLeader.move(to: CGPoint(x: screenRect.minX - 10, y: barCenterY))
                    barLeader.addLine(to: CGPoint(x: midX - 50, y: barCenterY))
                    context.stroke(
                        barLeader,
                        with: .color(PulsePalette.emerald.opacity(0.55)),
                        style: StrokeStyle(lineWidth: 1.0, lineCap: .round, dash: [2.5, 2.5])
                    )

                    // 右侧引线：悬浮工作窗 · 580pt
                    var windowLeader = Path()
                    windowLeader.move(to: CGPoint(x: midX + 64, y: expandedCenterY))
                    windowLeader.addLine(to: CGPoint(x: screenRect.maxX + 10, y: expandedCenterY))
                    context.stroke(
                        windowLeader,
                        with: .color(PulsePalette.sky.opacity(0.58)),
                        style: StrokeStyle(lineWidth: 1.0, lineCap: .round, dash: [2.5, 2.5])
                    )

                    // 双箭头 WindowShade 卷收/展开指示符
                    let chevronCenterY = (barCenterY + 5.5 + expandedCenterY - 12.5) / 2
                    for offset: CGFloat in [-2.0, 1.8] {
                        var chevron = Path()
                        chevron.move(to: CGPoint(x: midX - 4.5, y: chevronCenterY + offset - 1.4))
                        chevron.addLine(to: CGPoint(x: midX, y: chevronCenterY + offset + 1.4))
                        chevron.addLine(to: CGPoint(x: midX + 4.5, y: chevronCenterY + offset - 1.4))
                        context.stroke(
                            chevron,
                            with: .color(PulsePalette.sky.opacity(offset > 0 ? 0.90 : 0.48)),
                            style: StrokeStyle(lineWidth: 1.15, lineCap: .round, lineJoin: .round)
                        )
                    }
                }

                // 34pt OLED 静默长条矢量胶囊
                HStack(spacing: 4) {
                    Circle()
                        .fill(PulsePalette.emerald)
                        .frame(width: 4, height: 4)
                    RoundedRectangle(cornerRadius: 1, style: .continuous)
                        .fill(Color.white.opacity(0.55))
                        .frame(width: 34, height: 2.2)
                    Spacer(minLength: 0)
                    Circle()
                        .fill(PulsePalette.sky.opacity(0.9))
                        .frame(width: 3.5, height: 3.5)
                }
                .padding(.horizontal, 6)
                .frame(width: 92, height: 11)
                .background(
                    Capsule(style: .continuous)
                        .fill(Color.black)
                        .overlay(
                            Capsule(style: .continuous)
                                .stroke(Color.white.opacity(0.32), lineWidth: 1.0)
                        )
                )
                .position(x: midX, y: barCenterY)

                // 580pt 悬浮工作窗矢量缩影
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 4) {
                        Circle()
                            .fill(PulsePalette.emerald)
                            .frame(width: 3.5, height: 3.5)
                        RoundedRectangle(cornerRadius: 1, style: .continuous)
                            .fill(Color.white.opacity(0.58))
                            .frame(width: 24, height: 2.2)
                        RoundedRectangle(cornerRadius: 1, style: .continuous)
                            .fill(PulsePalette.sky.opacity(0.55))
                            .frame(width: 18, height: 2.2)
                        Spacer(minLength: 0)
                        RoundedRectangle(cornerRadius: 0.75, style: .continuous)
                            .fill(Color.white.opacity(0.28))
                            .frame(width: 10, height: 1.8)
                    }
                    HStack(spacing: 4) {
                        RoundedRectangle(cornerRadius: 2, style: .continuous)
                            .fill(Color.white.opacity(0.11))
                            .frame(height: 11)
                        RoundedRectangle(cornerRadius: 2, style: .continuous)
                            .fill(PulsePalette.emerald.opacity(0.18))
                            .frame(width: 36, height: 11)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .frame(width: 120, height: 25)
                .background(
                    RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                        .fill(Color.black)
                        .overlay(
                            RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                                .stroke(PulsePalette.sky.opacity(0.50), lineWidth: 1.0)
                        )
                )
                .position(x: midX, y: expandedCenterY)

                // 左侧标注
                VStack(alignment: .trailing, spacing: 2) {
                    Text("静默长条 · 34pt")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.emerald.opacity(0.92))
                    Text(expandGesture.title)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(Color.white.opacity(0.52))
                }
                .frame(width: 112, alignment: .trailing)
                .position(x: midX - monitorW / 2 - 68, y: barCenterY + 5)

                // 右侧标注
                VStack(alignment: .leading, spacing: 2) {
                    Text("悬浮工作窗 · 580pt")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.sky.opacity(0.94))
                    Text("顶边锚定 · 自由拖拽")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(Color.white.opacity(0.52))
                }
                .frame(width: 126, alignment: .leading)
                .position(x: midX + monitorW / 2 + 76, y: expandedCenterY - 2)
            }
        }
    }

    private func drawMacBookScreen(
        in context: inout GraphicsContext,
        centerX: CGFloat,
        topY: CGFloat,
        isHighlighted: Bool,
        isPrimaryTarget: Bool
    ) {
        let w: CGFloat = 96
        let h: CGFloat = 46
        let rect = CGRect(x: centerX - w / 2, y: topY, width: w, height: h)
        let screenPath = Path(roundedRect: rect, cornerRadius: 5)

        context.fill(
            screenPath,
            with: .color(Color.white.opacity(isPrimaryTarget ? 0.045 : 0.02))
        )

        context.stroke(
            screenPath,
            with: .color(
                isPrimaryTarget
                    ? Color.white.opacity(0.34)
                    : Color.white.opacity(isHighlighted ? 0.24 : 0.14)
            ),
            lineWidth: isPrimaryTarget ? 1.2 : 1.0
        )

        // 摄像头物理凹槽
        var notch = Path()
        notch.move(to: CGPoint(x: centerX - 10, y: topY))
        notch.addLine(to: CGPoint(x: centerX - 8, y: topY + 4.5))
        notch.addLine(to: CGPoint(x: centerX + 8, y: topY + 4.5))
        notch.addLine(to: CGPoint(x: centerX + 10, y: topY))
        notch.closeSubpath()
        context.fill(notch, with: .color(Color.black.opacity(0.85)))

        // 笔记本底座唇边
        let baseRect = CGRect(x: centerX - 55, y: topY + h + 2, width: 110, height: 3.5)
        context.fill(
            Path(roundedRect: baseRect, cornerRadius: 1.75),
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
        let w: CGFloat = 110
        let h: CGFloat = 49
        let rect = CGRect(x: centerX - w / 2, y: topY, width: w, height: h)
        let screenPath = Path(roundedRect: rect, cornerRadius: 4.5)

        context.fill(
            screenPath,
            with: .color(Color.white.opacity(isPrimaryTarget ? 0.045 : 0.02))
        )

        context.stroke(
            screenPath,
            with: .color(
                isPrimaryTarget
                    ? Color.white.opacity(0.34)
                    : Color.white.opacity(isHighlighted ? 0.24 : 0.14)
            ),
            lineWidth: isPrimaryTarget ? 1.2 : 1.0
        )

        // 显示器颈柱与底座
        let neck = CGRect(x: centerX - 5, y: topY + h, width: 10, height: 5)
        context.fill(Path(neck), with: .color(Color.white.opacity(isHighlighted ? 0.18 : 0.09)))
        let foot = CGRect(x: centerX - 18, y: topY + h + 5, width: 36, height: 2)
        context.fill(Path(roundedRect: foot, cornerRadius: 1), with: .color(Color.white.opacity(isHighlighted ? 0.24 : 0.11)))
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
            control1: CGPoint(x: start.x + 34, y: start.y - 18),
            control2: CGPoint(x: end.x - 38, y: end.y - 12)
        )
        context.stroke(
            arc,
            with: .color(PulsePalette.sky.opacity(0.65)),
            style: StrokeStyle(lineWidth: 1.35, lineCap: .round, dash: [4, 3.5])
        )

        // 矢量指针箭头置于飞线中段
        let cursorTip = CGPoint(x: (start.x + end.x) / 2 + 4, y: min(start.y, end.y) - 4)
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
            (17 * spread, 0.52),
            (23 * spread, 0.28),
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
        let width: CGFloat = isPinned ? 44 : 30
        let height: CGFloat = isPinned ? 23 : 8

        ZStack(alignment: .top) {
            RoundedRectangle(cornerRadius: isPinned ? 7 : 4.5, style: .continuous)
                .fill(Color.black)
                .overlay(
                    RoundedRectangle(cornerRadius: isPinned ? 7 : 4.5, style: .continuous)
                        .stroke(Color.white.opacity(0.28), lineWidth: 1.0)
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

// MARK: - Tab 4: 连接与权限实时链路拓扑矢量图

struct TelemetryTopologySchematicBanner: View {
    let isConnected: Bool
    let isAccessibilityTrusted: Bool
    let activeSessionCount: Int

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
                    Canvas { context, _ in
                        drawLinkSegment(
                            in: &context,
                            fromX: xs[0] + 22,
                            toX: xs[1] - 22,
                            y: nodeY,
                            active: isConnected,
                            phase: 0.0,
                            showPulseDot: false
                        )
                        drawLinkSegment(
                            in: &context,
                            fromX: xs[1] + 22,
                            toX: xs[2] - 22,
                            y: nodeY,
                            active: isConnected,
                            phase: 0.0,
                            showPulseDot: false
                        )
                        drawLinkSegment(
                            in: &context,
                            fromX: xs[2] + 22,
                            toX: xs[3] - 22,
                            y: nodeY,
                            active: isAccessibilityTrusted,
                            phase: 0.0,
                            showPulseDot: false
                        )
                    }

                    topologyNode(
                        icon: "terminal",
                        label: "AI 工具",
                        active: isConnected,
                        tint: PulsePalette.sky,
                        x: xs[0],
                        iconCenterY: nodeY
                    )

                    topologyNode(
                        icon: "cable.connector",
                        label: "本机通信地址",
                        active: isConnected,
                        tint: PulsePalette.emerald,
                        x: xs[1],
                        iconCenterY: nodeY
                    )

                    topologyNode(
                        icon: "waveform.path.ecg",
                        label: "Vigil 灵动岛",
                        active: isConnected,
                        tint: PulsePalette.emerald,
                        x: xs[2],
                        iconCenterY: nodeY
                    )

                    topologyNode(
                        icon: isAccessibilityTrusted ? "macwindow.on.rectangle" : "hand.raised.app",
                        label: "辅助功能 (Accessibility)",
                        active: isAccessibilityTrusted,
                        tint: isAccessibilityTrusted ? PulsePalette.emerald : PulsePalette.amber,
                        warningRing: !isAccessibilityTrusted,
                        x: xs[3],
                        iconCenterY: nodeY
                    )

                    Text(topologyStatusCaption)
                        .font(VigilSettingsTypography.captionMedium)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: w)
                        .position(x: w / 2, y: 100)
                }
            }
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: isConnected
            )
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: isAccessibilityTrusted
            )
        }
    }

    private var topologyStatusCaption: String {
        let socketText = isConnected ? "本地通信已连接（\(activeSessionCount) 个活跃会话）" : "正在重连本地通信"
        let axText = isAccessibilityTrusted ? "辅助功能已授权" : "未授予辅助功能权限（仅影响跳转原窗口和前台弹窗切换）"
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
        ZStack(alignment: .topTrailing) {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.white.opacity(active ? 0.055 : 0.025))
                .frame(width: 36, height: 36)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(
                            warningRing
                                ? PulsePalette.amber.opacity(0.52)
                                : Color.white.opacity(active ? 0.18 : 0.10),
                            style: StrokeStyle(
                                lineWidth: 1.0,
                                dash: warningRing ? [3.5, 2.5] : []
                            )
                        )
                )
                .overlay {
                    Image(systemName: icon)
                        .font(VigilSettingsTypography.cardTitle)
                        .foregroundStyle(Color.white.opacity(active ? 0.88 : (warningRing ? 0.68 : 0.48)))
                }

            Circle()
                .fill(warningRing ? PulsePalette.amber : (active ? tint : Color.white.opacity(0.24)))
                .frame(width: 5, height: 5)
                .padding(4.5)
        }
        .frame(width: 36, height: 36)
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

// MARK: - Tab 3: 按项目按需加载隔离机制示意图

struct ProjectScopedLoadingSchematicModel: Equatable {
    let focusProjectName: String?
    let isGlobalFocus: Bool
    let focusRuleCount: Int
    let dormantProjectSampleName: String?
    let dormantProjectCount: Int
    let dormantRuleCount: Int
    let globalRuleCount: Int
}

struct ProjectScopedLoadingSchematicBanner: View {
    let model: ProjectScopedLoadingSchematicModel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var focusProjectLabel: String {
        let trimmed = model.focusProjectName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "当前项目" : trimmed
    }

    private var leftNodeLabel: String {
        if model.isGlobalFocus {
            return "任意项目会话"
        }
        return "进入 \(focusProjectLabel)"
    }

    private var middleNodeLabel: String {
        model.isGlobalFocus ? "全局规则库" : "按目录自动匹配"
    }

    private var activeBranchTitle: String {
        if model.isGlobalFocus {
            return model.focusRuleCount > 0 ? "全局通用规则 (\(model.focusRuleCount) 条)" : "全局通用规则"
        }
        return model.focusRuleCount > 0
            ? "\(focusProjectLabel) 规则 (\(model.focusRuleCount) 条)"
            : "\(focusProjectLabel) 规则"
    }

    private var activeBranchStatus: String {
        model.isGlobalFocus ? "全项目生效" : "按需加载"
    }

    private var dormantBranchTitle: String {
        if model.isGlobalFocus {
            if model.dormantProjectCount > 0 && model.dormantRuleCount > 0 {
                return "\(model.dormantProjectCount) 个项目专属规则 (\(model.dormantRuleCount) 条)"
            }
            return "各项目专属规则"
        }
        let sample = model.dormantProjectSampleName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if model.dormantProjectCount == 1, !sample.isEmpty {
            return model.dormantRuleCount > 0 ? "\(sample) 规则 (\(model.dormantRuleCount) 条)" : "\(sample) 规则"
        }
        if model.dormantProjectCount > 1, !sample.isEmpty {
            return model.dormantRuleCount > 0
                ? "\(sample) 等 \(model.dormantProjectCount) 个项目 (\(model.dormantRuleCount) 条)"
                : "\(sample) 等 \(model.dormantProjectCount) 个项目"
        }
        if model.dormantRuleCount > 0 {
            return "其他项目规则 (\(model.dormantRuleCount) 条)"
        }
        return "其他项目规则"
    }

    private var dormantBranchStatus: String {
        model.isGlobalFocus ? "仍按目录隔离" : "静默 · 0 占用"
    }

    private var schematicCaption: String {
        if model.isGlobalFocus {
            return "全局规则对本机所有项目生效  ·  可展开下方带来源标记的规则一键退回原项目"
        }
        if model.globalRuleCount > 0 {
            return "仅进入对应项目目录时才按需加载（不改项目 Git），其余项目静默不占上下文  ·  另有全局通用 \(model.globalRuleCount) 条"
        }
        return "仅进入对应项目目录时才按需加载与拦截（不改项目 Git），其他项目规则零上下文占用"
    }

    var body: some View {
        VigilSchematicFrame(height: 146) {
            GeometryReader { geo in
                let w = max(360, geo.size.width)
                let leftMargin: CGFloat = 62
                let rightMargin: CGFloat = 22
                let node0X = leftMargin
                let node1X = max(node0X + 124, w * 0.33)
                let rightCardLeftX = max(node1X + 58, w * 0.52)
                let rightCardWidth = max(168, w - rightMargin - rightCardLeftX)
                let rightCardCenterX = rightCardLeftX + rightCardWidth / 2.0

                let midY: CGFloat = 56
                let topBranchY: CGFloat = 34
                let botBranchY: CGFloat = 78

                ZStack(alignment: .topLeading) {
                    Canvas { context, _ in
                        // 左节点 -> 中间路由节点
                        drawHorizontalLink(
                            in: &context,
                            fromX: node0X + 22,
                            toX: node1X - 22,
                            y: midY
                        )

                        // 中间路由节点 -> 上分支（当前项目按需激活，翠绿实线）
                        drawBranchCurve(
                            in: &context,
                            from: CGPoint(x: node1X + 22, y: midY),
                            to: CGPoint(x: rightCardLeftX - 4, y: topBranchY),
                            active: true
                        )

                        // 中间路由节点 -> 下分支（其他项目静默隔离，虚线）
                        drawBranchCurve(
                            in: &context,
                            from: CGPoint(x: node1X + 22, y: midY),
                            to: CGPoint(x: rightCardLeftX - 4, y: botBranchY),
                            active: false
                        )
                    }

                    schematicNode(
                        icon: "terminal",
                        label: leftNodeLabel,
                        dotTint: PulsePalette.sky,
                        x: node0X,
                        iconCenterY: midY
                    )

                    schematicNode(
                        icon: model.isGlobalFocus ? "globe" : "arrow.triangle.branch",
                        label: middleNodeLabel,
                        dotTint: PulsePalette.emerald,
                        x: node1X,
                        iconCenterY: midY
                    )

                    branchCard(
                        icon: model.isGlobalFocus ? "globe" : "folder.fill",
                        title: activeBranchTitle,
                        status: activeBranchStatus,
                        active: true,
                        width: rightCardWidth
                    )
                    .position(x: rightCardCenterX, y: topBranchY)

                    branchCard(
                        icon: "folder",
                        title: dormantBranchTitle,
                        status: dormantBranchStatus,
                        active: false,
                        width: rightCardWidth
                    )
                    .position(x: rightCardCenterX, y: botBranchY)

                    Text(schematicCaption)
                        .font(VigilSettingsTypography.captionMedium)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .padding(.horizontal, 16)
                        .frame(width: w)
                        .position(x: w / 2.0, y: 124)
                }
            }
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.stateChange,
                value: model
            )
        }
    }

    @ViewBuilder
    private func schematicNode(
        icon: String,
        label: String,
        dotTint: Color,
        x: CGFloat,
        iconCenterY: CGFloat
    ) -> some View {
        ZStack(alignment: .topTrailing) {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.white.opacity(0.055))
                .frame(width: 36, height: 36)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(Color.white.opacity(0.18), lineWidth: 1.0)
                )
                .overlay {
                    Image(systemName: icon)
                        .font(VigilSettingsTypography.cardTitle)
                        .foregroundStyle(Color.white.opacity(0.88))
                }

            Circle()
                .fill(dotTint)
                .frame(width: 5, height: 5)
                .padding(4.5)
        }
        .frame(width: 36, height: 36)
        .position(x: x, y: iconCenterY)

        Text(label)
            .font(VigilSettingsTypography.captionMedium)
            .foregroundStyle(Color.white.opacity(0.84))
            .lineLimit(1)
            .truncationMode(.middle)
            .frame(maxWidth: 112)
            .position(x: x, y: iconCenterY + 29)
    }

    private func branchCard(
        icon: String,
        title: String,
        status: String,
        active: Bool,
        width: CGFloat
    ) -> some View {
        HStack(alignment: .center, spacing: 7) {
            Image(systemName: icon)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(active ? PulsePalette.emerald : Color.white.opacity(0.38))

            Text(title)
                .font(VigilSettingsTypography.captionMedium)
                .monospacedDigit()
                .foregroundStyle(Color.white.opacity(active ? 0.90 : 0.46))
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 4) {
                if active {
                    Circle()
                        .fill(PulsePalette.emerald)
                        .frame(width: 4.5, height: 4.5)
                }
                Text(status)
                    .font(active ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.caption)
                    .foregroundStyle(active ? PulsePalette.emerald : Color.white.opacity(0.42))
                    .lineLimit(1)
            }
            .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, 11)
        .frame(width: width, height: 34)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(active ? PulsePalette.emerald.opacity(0.085) : Color.white.opacity(0.024))
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .stroke(
                            active ? PulsePalette.emerald.opacity(0.34) : Color.white.opacity(0.13),
                            style: StrokeStyle(
                                lineWidth: 1.0,
                                dash: active ? [] : [3.5, 3.0]
                            )
                        )
                )
        )
    }

    private func drawHorizontalLink(
        in context: inout GraphicsContext,
        fromX: CGFloat,
        toX: CGFloat,
        y: CGFloat
    ) {
        guard toX > fromX else { return }
        var line = Path()
        line.move(to: CGPoint(x: fromX, y: y))
        line.addLine(to: CGPoint(x: toX, y: y))
        context.stroke(
            line,
            with: .color(PulsePalette.emerald.opacity(0.65)),
            style: StrokeStyle(lineWidth: 1.6, lineCap: .round)
        )
    }

    private func drawBranchCurve(
        in context: inout GraphicsContext,
        from start: CGPoint,
        to end: CGPoint,
        active: Bool
    ) {
        guard end.x > start.x else { return }
        let midX = start.x + (end.x - start.x) * 0.5
        var curve = Path()
        curve.move(to: start)
        curve.addCurve(
            to: end,
            control1: CGPoint(x: midX, y: start.y),
            control2: CGPoint(x: midX, y: end.y)
        )

        if active {
            context.stroke(
                curve,
                with: .color(PulsePalette.emerald.opacity(0.75)),
                style: StrokeStyle(lineWidth: 1.6, lineCap: .round)
            )
            let dotRect = CGRect(x: end.x - 2.5, y: end.y - 2.5, width: 5, height: 5)
            context.fill(Path(ellipseIn: dotRect), with: .color(PulsePalette.emerald))
        } else {
            context.stroke(
                curve,
                with: .color(Color.white.opacity(0.22)),
                style: StrokeStyle(lineWidth: 1.2, lineCap: .round, dash: [4, 3.5])
            )
        }
    }
}
