import SwiftUI

// ============================================================================
// MagneticCoilFieldView — 精密分段电磁定子线圈轨 + 180ms 闭合脉冲
//
// 设计美学：OLED 黑曜石精密硬件仪器风（MagSafe / 光学刻度 / 电磁线圈绕组），
// 克制高级，零廉价霓虹糊光。
// 渲染红线：
//   - 驱动全部基于 SwiftUI Animatable + Canvas，静止时 0 帧率、0 Timer、0 CPU；
//   - 严禁 .blur( / .compositingGroup( / matchedGeometryEffect( / 裸 TimelineView。
// ============================================================================

struct MagneticCoilFieldView: View {
    let edge: FloatingDockEdge
    let intensity: CGFloat
    let isLocked: Bool
    let railSpanLength: CGFloat
    let railCenterOffset: CGFloat
    let accentColor: Color
    let latchGeneration: UInt64
    let isDischarging: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var animatedLatchProgress: CGFloat = 0
    @State private var lastTriggeredGeneration: UInt64 = 0

    init(
        edge: FloatingDockEdge,
        intensity: CGFloat,
        isLocked: Bool,
        railSpanLength: CGFloat,
        railCenterOffset: CGFloat = 0,
        accentColor: Color = PulsePalette.sky,
        latchGeneration: UInt64 = 0,
        isDischarging: Bool = false
    ) {
        self.edge = edge
        self.intensity = intensity
        self.isLocked = isLocked
        self.railSpanLength = railSpanLength
        self.railCenterOffset = railCenterOffset
        self.accentColor = accentColor
        self.latchGeneration = latchGeneration
        self.isDischarging = isDischarging
    }

    init(state: MagneticCoilRenderState) {
        self.init(
            edge: state.edge,
            intensity: state.intensity,
            isLocked: state.isLocked,
            railSpanLength: state.railSpanLength,
            railCenterOffset: state.railCenterOffset,
            accentColor: state.accentColor,
            latchGeneration: state.latchGeneration,
            isDischarging: state.isDischarging
        )
    }

    private var clampedIntensity: CGFloat {
        min(1, max(0, intensity))
    }

    private var targetLockedProgress: CGFloat {
        isLocked ? 1 : 0
    }

    var body: some View {
        MagneticCoilCanvas(
            edge: edge,
            railSpanLength: railSpanLength,
            railCenterOffset: railCenterOffset,
            isDischarging: isDischarging,
            accentColor: accentColor,
            intensity: clampedIntensity,
            lockedProgress: targetLockedProgress,
            latchProgress: animatedLatchProgress
        )
        .allowsHitTesting(false)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.08), value: clampedIntensity)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: targetLockedProgress)
        .onAppear {
            triggerLatchIfNeeded(generation: latchGeneration, discharging: isDischarging)
        }
        .onChange(of: latchGeneration) { _, newValue in
            triggerLatchIfNeeded(generation: newValue, discharging: isDischarging)
        }
        .onChange(of: isDischarging) { _, discharging in
            if !discharging {
                var tx = Transaction()
                tx.disablesAnimations = true
                withTransaction(tx) {
                    animatedLatchProgress = 0
                }
            }
        }
    }

    private func triggerLatchIfNeeded(generation: UInt64, discharging: Bool) {
        guard discharging, generation != 0, generation != lastTriggeredGeneration else { return }
        lastTriggeredGeneration = generation

        guard !reduceMotion else {
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                animatedLatchProgress = 0
            }
            return
        }

        let needsResetTick = animatedLatchProgress > 0.001
        if needsResetTick {
            var resetTx = Transaction()
            resetTx.disablesAnimations = true
            withTransaction(resetTx) {
                animatedLatchProgress = 0
            }
            DispatchQueue.main.async {
                guard lastTriggeredGeneration == generation else { return }
                withAnimation(.easeOut(duration: 0.18)) {
                    animatedLatchProgress = 1
                }
            }
        } else {
            withAnimation(.easeOut(duration: 0.18)) {
                animatedLatchProgress = 1
            }
        }
    }
}

/// 供 `Animatable` + `Canvas` 直接驱动的电磁定子线圈画布。
/// 可直接传入静态 `latchProgress` 用于离屏渲染验证。
struct MagneticCoilCanvas: View, Animatable {
    let edge: FloatingDockEdge
    let railSpanLength: CGFloat
    var railCenterOffset: CGFloat = 0
    var isDischarging: Bool = false
    let accentColor: Color

    var intensity: CGFloat
    var lockedProgress: CGFloat
    var latchProgress: CGFloat

    private static let iceWhite = Color(agentPulseHex: 0xEAF4FF)

    var animatableData: AnimatablePair<CGFloat, AnimatablePair<CGFloat, CGFloat>> {
        get {
            AnimatablePair(intensity, AnimatablePair(lockedProgress, latchProgress))
        }
        set {
            intensity = newValue.first
            lockedProgress = newValue.second.first
            latchProgress = newValue.second.second
        }
    }

    var body: some View {
        Canvas(opaque: false, colorMode: .nonLinear, rendersAsynchronously: false) { context, size in
            guard edge != .none else { return }
            let clampedLatch = min(1, max(0, latchProgress))
            let dischargeEnvelope: CGFloat = isDischarging
                ? (1 - clampedLatch) * (1 - clampedLatch)
                : 1.0
            let clampedIntensity = min(1, max(0, intensity)) * dischargeEnvelope
            let clampedLock = min(1, max(0, lockedProgress)) * dischargeEnvelope

            let isDischargeActive = clampedLatch > 0.001 && clampedLatch < 0.999
            guard clampedIntensity > 0.001 || clampedLock > 0.001 || isDischargeActive else { return }

            let axisLength = edge.isHorizontalEdge ? size.width : size.height
            let span = min(max(36, axisLength - 16), max(72, railSpanLength))
            let halfSpan = span * 0.5
            let rawCenter = axisLength * 0.5 + railCenterOffset
            let minCenter = min(axisLength * 0.5, halfSpan + 8)
            let maxCenter = max(axisLength * 0.5, axisLength - halfSpan - 8)
            let centerAlong = min(maxCenter, max(minCenter, rawCenter))

            func point(along offset: CGFloat, inset: CGFloat) -> CGPoint {
                switch edge {
                case .top:
                    return CGPoint(x: centerAlong + offset, y: inset)
                case .bottom:
                    return CGPoint(x: centerAlong + offset, y: size.height - inset)
                case .left:
                    return CGPoint(x: inset, y: centerAlong + offset)
                case .right:
                    return CGPoint(x: size.width - inset, y: centerAlong + offset)
                case .none:
                    return .zero
                }
            }

            func fillCapsule(along offset: CGFloat, length: CGFloat, thickness: CGFloat, inset: CGFloat, color: Color) {
                let p = point(along: offset, inset: inset)
                let rect: CGRect
                if edge.isHorizontalEdge {
                    rect = CGRect(x: p.x - length * 0.5, y: p.y - thickness * 0.5, width: length, height: thickness)
                } else {
                    rect = CGRect(x: p.x - thickness * 0.5, y: p.y - length * 0.5, width: thickness, height: length)
                }
                let radius = min(rect.width, rect.height) * 0.5
                context.fill(Path(roundedRect: rect, cornerRadius: radius, style: .continuous), with: .color(color))
            }

            func drawSegment(from startAlong: CGFloat, to endAlong: CGFloat, inset: CGFloat, width: CGFloat, shading: GraphicsContext.Shading) {
                var path = Path()
                path.move(to: point(along: startAlong, inset: inset))
                path.addLine(to: point(along: endAlong, inset: inset))
                context.stroke(path, with: shading, style: StrokeStyle(lineWidth: width, lineCap: .round))
            }

            // 1. 主导磁基轨（Stator Core Rail）：两层叠画，两端渐隐至 0
            let dischargeRailBoost = isDischargeActive ? (1 - clampedLatch) * (1 - clampedLatch) * 0.65 : 0
            let railStrength = min(1, max(clampedIntensity, dischargeRailBoost))
            if railStrength > 0.001 {
                let railStart = point(along: -halfSpan, inset: 1.5)
                let railEnd = point(along: halfSpan, inset: 1.5)

                let baseBandGradient = Gradient(stops: [
                    .init(color: accentColor.opacity(0), location: 0.0),
                    .init(color: accentColor.opacity(0.18 * railStrength), location: 0.24),
                    .init(color: accentColor.opacity(0.22 * railStrength), location: 0.5),
                    .init(color: accentColor.opacity(0.18 * railStrength), location: 0.76),
                    .init(color: accentColor.opacity(0), location: 1.0),
                ])
                drawSegment(
                    from: -halfSpan,
                    to: halfSpan,
                    inset: 1.5,
                    width: 3.5,
                    shading: .linearGradient(baseBandGradient, startPoint: railStart, endPoint: railEnd)
                )

                let coreLineAlpha = min(1, railStrength * (0.68 + 0.26 * clampedLock))
                let coreGradient = Gradient(stops: [
                    .init(color: accentColor.opacity(0), location: 0.0),
                    .init(color: accentColor.opacity(0.45 * coreLineAlpha), location: 0.20),
                    .init(color: Self.iceWhite.opacity(0.95 * coreLineAlpha), location: 0.5),
                    .init(color: accentColor.opacity(0.45 * coreLineAlpha), location: 0.80),
                    .init(color: accentColor.opacity(0), location: 1.0),
                ])
                drawSegment(
                    from: -halfSpan,
                    to: halfSpan,
                    inset: 1.5,
                    width: 1.5,
                    shading: .linearGradient(coreGradient, startPoint: railStart, endPoint: railEnd)
                )
            }

            // 2. 3 层精密分段感应线圈光栅（Segmented Coil Windings）
            // 沿主轴 5pt 步距排布 1.0pt 极细短线绕组，层间距随 intensity 从 11pt 压缩至 4.5pt
            if clampedIntensity > 0.02 {
                let layerSpacing = 11.0 - (11.0 - 4.5) * clampedIntensity
                let baseInset: CGFloat = 6.5
                let step: CGFloat = 5.0
                let windingLength: CGFloat = 2.8
                let intensitySquared = clampedIntensity * clampedIntensity
                let layerSpanRatios: [CGFloat] = [1.0, 0.80, 0.58]
                let layerWeights: [Double] = [0.68, 0.40, 0.20]

                for layer in 0..<3 {
                    let layerInset = baseInset + CGFloat(layer) * layerSpacing
                    let layerHalfSpan = halfSpan * layerSpanRatios[layer]
                    let layerWeight = layerWeights[layer]
                    let count = Int(floor((layerHalfSpan * 2) / step))
                    guard count > 0 else { continue }

                    let totalSpan = CGFloat(count) * step
                    let startOffset = -totalSpan * 0.5
                    let layerColor = layer == 0
                        ? Self.iceWhite.opacity(0.85)
                        : accentColor

                    for idx in 0...count {
                        let offset = startOffset + CGFloat(idx) * step
                        let norm = Double(offset / max(1, layerHalfSpan))
                        let gaussian = exp(-(norm * norm * 4.4))
                        let alpha = gaussian * Double(intensitySquared) * layerWeight
                        guard alpha > 0.015 else { continue }

                        let tickColor = layer == 0 && abs(norm) > 0.45
                            ? accentColor.opacity(alpha)
                            : layerColor.opacity(alpha)

                        fillCapsule(
                            along: offset,
                            length: windingLength,
                            thickness: 1.0,
                            inset: layerInset,
                            color: tickColor
                        )
                    }
                }
            }

            // 3. 锁定卡扣准星（Locking Detent Core）：进入 18pt 锁定区后亮起
            if clampedLock > 0.01 {
                let detentAlpha = Double(clampedLock)
                // 中心 28 × 2.5pt 锐利磁扣核心胶囊
                fillCapsule(
                    along: 0,
                    length: 28,
                    thickness: 2.5,
                    inset: 2.2,
                    color: Self.iceWhite.opacity(0.95 * detentAlpha)
                )
                // 外缘细微主题色描衬
                fillCapsule(
                    along: 0,
                    length: 34,
                    thickness: 1.0,
                    inset: 1.2,
                    color: accentColor.opacity(0.58 * detentAlpha)
                )

                // 对称两侧极细 4pt 准星卡爪
                for sign in [-1.0, 1.0] {
                    let s = CGFloat(sign)
                    let bracketAlong = s * 20.0
                    let innerAlong = bracketAlong - s * 4.0

                    var claw = Path()
                    claw.move(to: point(along: innerAlong, inset: 5.5))
                    claw.addLine(to: point(along: bracketAlong, inset: 5.5))
                    claw.addLine(to: point(along: bracketAlong, inset: 8.5))
                    context.stroke(
                        claw,
                        with: .color(Self.iceWhite.opacity(0.76 * detentAlpha)),
                        style: StrokeStyle(lineWidth: 1.0, lineCap: .round, lineJoin: .round)
                    )
                }
            }

            // 4. 180ms 闭合电磁脉冲（Latch Discharge Ripple）：对称高频闭合光环脉冲
            if isDischargeActive {
                let decay = Double((1.0 - clampedLatch) * (1.0 - clampedLatch))
                let travel = span * 0.6 * clampedLatch
                let maxTravel = max(0, axisLength * 0.5 - 6)
                let clampedTravel = min(maxTravel, travel)
                let pulseLen = 14 + 12 * clampedLatch

                for sign in [-1.0, 1.0] {
                    let s = CGFloat(sign)
                    let center = s * clampedTravel
                    // 主闭合脉冲光弧
                    fillCapsule(
                        along: center,
                        length: pulseLen,
                        thickness: 2.2,
                        inset: 1.8,
                        color: Self.iceWhite.opacity(0.95 * decay)
                    )
                    // 伴随主题色副波
                    fillCapsule(
                        along: center,
                        length: pulseLen * 1.45,
                        thickness: 1.0,
                        inset: 4.5,
                        color: accentColor.opacity(0.72 * decay)
                    )
                }

                // 中心瞬间闭合亮点
                if clampedLatch < 0.55 {
                    let centerDecay = Double((1 - clampedLatch / 0.55) * (1 - clampedLatch / 0.55))
                    fillCapsule(
                        along: 0,
                        length: 36 * (1 - clampedLatch * 0.4),
                        thickness: 3.0,
                        inset: 2.0,
                        color: Self.iceWhite.opacity(0.9 * centerDecay)
                    )
                }
            }
        }
    }
}
