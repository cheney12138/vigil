import SwiftUI

// ============================================================================
// VigilPulseMonitorView & WaveInlinePulseMonitorView
//
// 架构与算法要点：
//   1. Equatable 视图隔离：外层仅提取轻量 Equatable 值传递给画布子视图，
//      后台每 1.2s 刷新 PulseStore 时若生命体征状态未变，SwiftUI 100% 跳过重建 TimelineView，
//      彻底消除周期性掉帧顿挫。
//   2. C^2 连续五次样条非周期合成器（VitalWaveSynth）：以 SplitMix64 哈希 + 五次平滑插值
//      驱动思考波、呼吸波与 QRS 心电复合波；非运行状态或减动效模式不启动 TimelineView。
//
// macOS 26 铁律：全程纯 Canvas 几何绘制，严禁 `.blur(...)` 与 `.compositingGroup()`。
// ============================================================================

enum VitalPulseMode: Equatable {
    case disconnected
    case idle(verified: Bool)
    case thinking
    case executing(workers: Int, watch: Bool)
    case waitingUser
    case alert

    var isAnimated: Bool {
        switch self {
        case .disconnected, .idle:
            return false
        case .thinking, .executing, .waitingUser, .alert:
            return true
        }
    }

    var primaryTint: Color {
        switch self {
        case .disconnected:
            return PulsePalette.tertiaryText
        case .idle(let verified):
            return verified ? PulsePalette.emerald.opacity(0.78) : PulsePalette.secondaryText
        case .thinking:
            return PulsePalette.sky
        case .executing(_, let watch):
            return watch ? PulsePalette.warn : PulsePalette.emerald
        case .waitingUser:
            return PulsePalette.amber
        case .alert:
            return PulsePalette.coral
        }
    }

    var statusLabel: String {
        switch self {
        case .disconnected:
            return "未连接守护进程"
        case .idle(let verified):
            return verified ? "静息待命 · 末轮校验通过" : "静息待命"
        case .thinking:
            return "LLM 深度思考推理中"
        case .executing(let workers, let watch):
            let base = workers > 1 ? "并行执行工具中（×\(workers)）" : "正在执行工具"
            return watch ? "\(base) · 需留意耗时" : base
        case .waitingUser:
            return "等待你确认授权或回答"
        case .alert:
            return "检测到阻塞或执行异常"
        }
    }
}

// MARK: - 共享波形数学合成器

private enum VitalWaveSynth {
    /// SplitMix64 确定性 64 位整数混洗（零内存分配）。
    static func splitMix64(_ state: UInt64) -> UInt64 {
        var z = state &+ 0x9E3779B97F4A7C15
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }

    /// 将 64 位无符号哈希均匀映射到 [0.0, 1.0)。
    static func hashUnit01(_ input: UInt64) -> Double {
        Double(splitMix64(input) >> 11) * (1.0 / 9007199254740992.0)
    }

    /// 一维 C^2 连续五次样条值噪声 [-1.0, 1.0]，用于平滑相位与包络调制。
    static func smoothNoise1D(_ x: Double, seed: UInt64) -> Double {
        let floorX = floor(x)
        let i0 = Int64(floorX)
        let i1 = i0 &+ 1
        let f = x - floorX
        let fade = f * f * f * (f * (f * 6.0 - 15.0) + 10.0)
        let v0 = hashUnit01(UInt64(bitPattern: i0) &+ seed) * 2.0 - 1.0
        let v1 = hashUnit01(UInt64(bitPattern: i1) &+ seed) * 2.0 - 1.0
        return v0 + (v1 - v0) * fade
    }

    /// 正负交替随机峰谷样条波：每一拍自动跨基线正负起伏，C^2 平滑零跳变。
    static func lobeWave1D(_ x: Double, seed: UInt64) -> Double {
        let floorX = floor(x)
        let i0 = Int64(floorX)
        let i1 = i0 &+ 1
        let f = x - floorX
        let fade = f * f * f * (f * (f * 6.0 - 15.0) + 10.0)
        let sign0: Double = (i0 & 1 == 0) ? 1.0 : -1.0
        let sign1: Double = -sign0
        let v0 = sign0 * (0.28 + 0.72 * hashUnit01(UInt64(bitPattern: i0) &+ seed))
        let v1 = sign1 * (0.28 + 0.72 * hashUnit01(UInt64(bitPattern: i1) &+ seed))
        return v0 + (v1 - v0) * fade
    }

    /// 锐利 QRS 心电复合波（P-Q-R-S-T），每拍峰值带轻微随机呼吸调制。
    static func ecgComplex(_ x: Double, seed: UInt64) -> Double {
        let beat = Int64(floor(x))
        let u = x - Double(beat)
        let beatAmp = 0.86 + 0.22 * hashUnit01(UInt64(bitPattern: beat) &+ seed)

        let pWave = 0.16 * exp(-pow((u - 0.18) / 0.046, 2))
        let qDip = -0.22 * exp(-pow((u - 0.34) / 0.017, 2))
        let rPeak = 1.00 * exp(-pow((u - 0.39) / 0.016, 2))
        let sDip = -0.36 * exp(-pow((u - 0.44) / 0.019, 2))
        let tWave = 0.24 * exp(-pow((u - 0.65) / 0.068, 2))
        return (pWave + qDip + rPeak + sDip + tWave) * beatAmp
    }

    /// 双峰警戒心跳/停滞脉冲（高张力紧凑双 R 峰，辨识度极高）。
    static func alertPulseComplex(_ x: Double, seed: UInt64) -> Double {
        let beat = Int64(floor(x))
        let u = x - Double(beat)
        let beatAmp = 0.90 + 0.16 * hashUnit01(UInt64(bitPattern: beat) &+ seed)

        let r1 = 1.00 * exp(-pow((u - 0.28) / 0.020, 2))
        let s1 = -0.44 * exp(-pow((u - 0.33) / 0.020, 2))
        let r2 = 0.72 * exp(-pow((u - 0.45) / 0.022, 2))
        let s2 = -0.28 * exp(-pow((u - 0.50) / 0.022, 2))
        let tremor = 0.09 * smoothNoise1D(x * 7.5, seed: seed &+ 31)
        return (r1 + s1 + r2 + s2 + tremor) * beatAmp
    }
}

// MARK: - 卡片状态行右上角无框舒展长条生命体征示波器

struct WaveInlinePulseMonitorView: View {
    let wave: WorkWave
    let hasPendingInteraction: Bool
    let isAlert: Bool
    var isPaused: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static func resolveMode(
        wave: WorkWave,
        hasPendingInteraction: Bool,
        isAlert: Bool
    ) -> VitalPulseMode {
        let states = wave.isRunning ? wave.activeWorkerStates : wave.workers.map(\.liveState)
        if hasPendingInteraction {
            return .waitingUser
        }
        if isAlert
            || wave.health == .alert
            || states.contains(.stalled)
            || wave.activeGuardrail?.code == "stalled"
            || wave.activeGuardrail?.isRed == true
            || wave.deliveryReceipt?.isFailingExit == true
            || (wave.stopAttribution?.isLlmFault == true && wave.stopAttribution?.isRed == true) {
            return .alert
        }
        if wave.isRunning && states.contains(.waitingUser) {
            return .waitingUser
        }
        if wave.isRunning && states.contains(.executingTool) {
            let workers = max(1, wave.runningWorkerCount > 0 ? wave.runningWorkerCount : wave.totalWorkerCount)
            return .executing(workers: workers, watch: wave.health == .watch || wave.hasVisibleAmberAlert)
        }
        if wave.isRunning {
            return .thinking
        }
        return .idle(verified: wave.evidenceLevel == .verifiedPass)
    }

    static func shouldAnimate(
        wave: WorkWave,
        hasPendingInteraction: Bool,
        mode: VitalPulseMode,
        reduceMotion: Bool,
        isPaused: Bool
    ) -> Bool {
        guard !reduceMotion, !isPaused, mode.isAnimated else { return false }
        return wave.isRunning || hasPendingInteraction
    }

    var body: some View {
        let mode = Self.resolveMode(
            wave: wave,
            hasPendingInteraction: hasPendingInteraction,
            isAlert: isAlert
        )
        let isAnimated = Self.shouldAnimate(
            wave: wave,
            hasPendingInteraction: hasPendingInteraction,
            mode: mode,
            reduceMotion: reduceMotion,
            isPaused: isPaused
        )
        let helpText = "生命体征 · \(mode.statusLabel)"

        WaveInlineOscilloscopeCanvas(mode: mode, isAnimated: isAnimated)
            .equatable()
            .frame(minWidth: 96, maxWidth: 210, minHeight: 18, maxHeight: 18)
            .help(helpText)
            .accessibilityLabel(helpText)
    }
}

private struct WaveInlineOscilloscopeCanvas: View, Equatable {
    let mode: VitalPulseMode
    let isAnimated: Bool

    private static let timeOrigin: TimeInterval = Date.timeIntervalSinceReferenceDate
    private static let staticSnapshotTime: TimeInterval = 1.45

    var body: some View {
        if isAnimated {
            TimelineView(.animation) { context in
                let t = context.date.timeIntervalSinceReferenceDate - Self.timeOrigin
                renderCanvas(time: t)
            }
        } else {
            renderCanvas(time: Self.staticSnapshotTime)
        }
    }

    private func renderCanvas(time t: TimeInterval) -> some View {
        Canvas { ctx, size in
            guard size.width > 8, size.height > 4 else { return }
            drawBaselineReticle(in: &ctx, size: size)

            switch mode {
            case .waitingUser:
                drawBreathingAmberWave(in: &ctx, size: size, time: t)
            case .alert:
                drawAlertPulseWave(in: &ctx, size: size, time: t)
            case .thinking:
                drawThinkingDualWave(in: &ctx, size: size, time: t)
            case .executing(let workers, let watch):
                drawExecutingEcgWave(in: &ctx, size: size, time: t, workers: workers, watch: watch)
            case .idle(let verified):
                drawInlineStaticTrace(
                    in: &ctx,
                    size: size,
                    color: verified ? PulsePalette.emerald : Color.white,
                    alpha: verified ? 0.55 : 0.28
                )
            case .disconnected:
                drawInlineStaticTrace(in: &ctx, size: size, color: PulsePalette.tertiaryText, alpha: 0.5)
            }
        }
    }

    /// 纯 Canvas 水平线性渐变边缘淡入淡出（前 14% 淡入、后 14% 淡出）。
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

    private func drawBaselineReticle(in ctx: inout GraphicsContext, size: CGSize) {
        let midY = size.height * 0.5
        var centerLine = Path()
        centerLine.move(to: CGPoint(x: 0, y: midY))
        centerLine.addLine(to: CGPoint(x: size.width, y: midY))
        ctx.stroke(
            centerLine,
            with: edgeFadedShading(color: .white, alpha: 0.055, size: size),
            style: StrokeStyle(lineWidth: 0.6, dash: [2.5, 2.5])
        )
    }

    /// 暖金平滑呼吸波（待确认 / 等待用户交互）。
    private func drawBreathingAmberWave(in ctx: inout GraphicsContext, size: CGSize, time: TimeInterval) {
        let midY = size.height * 0.5
        let peakAmp: CGFloat = 6.2
        let samples = max(84, Int(size.width * 1.1))
        let cycles = max(1.8, Double(size.width) / 72.0)

        var primaryPath = Path()
        var secondaryPath = Path()

        for i in 0...samples {
            let u = Double(i) / Double(samples)
            let x = CGFloat(u) * size.width

            let phase1 = (u * cycles - time * 0.42) * .pi * 2.0
            let mod1 = 0.72 + 0.28 * VitalWaveSynth.smoothNoise1D(u * 2.0 - time * 0.30, seed: 71)
            let y1 = sin(phase1) * mod1

            let phase2 = (u * cycles * 0.78 + time * 0.28 + 0.45) * .pi * 2.0
            let mod2 = 0.68 + 0.24 * VitalWaveSynth.smoothNoise1D(u * 1.7 + time * 0.24, seed: 83)
            let y2 = sin(phase2) * mod2 * 0.72

            let pt1 = CGPoint(x: x, y: midY - CGFloat(y1) * peakAmp)
            let pt2 = CGPoint(x: x, y: midY - CGFloat(y2) * peakAmp)

            if i == 0 {
                primaryPath.move(to: pt1)
                secondaryPath.move(to: pt2)
            } else {
                primaryPath.addLine(to: pt1)
                secondaryPath.addLine(to: pt2)
            }
        }

        ctx.stroke(
            secondaryPath,
            with: edgeFadedShading(color: PulsePalette.amber, alpha: 0.34, size: size),
            style: StrokeStyle(lineWidth: 1.0, lineCap: .round, lineJoin: .round)
        )
        ctx.stroke(
            primaryPath,
            with: edgeFadedShading(color: PulsePalette.amber, alpha: 0.94, size: size),
            style: StrokeStyle(lineWidth: 1.45, lineCap: .round, lineJoin: .round)
        )
    }

    /// 珊瑚红警戒心跳 / 停滞脉冲。
    private func drawAlertPulseWave(in ctx: inout GraphicsContext, size: CGSize, time: TimeInterval) {
        let midY = size.height * 0.56
        let peakAmp: CGFloat = 7.3
        let samples = max(96, Int(size.width * 1.3))
        let cycles = max(2.0, Double(size.width) / 62.0)

        var primaryPath = Path()
        var secondaryPath = Path()

        for i in 0...samples {
            let u = Double(i) / Double(samples)
            let x = CGFloat(u) * size.width

            let p1 = u * cycles - time * 1.05
            let p2 = u * cycles * 0.96 - time * 1.05 + 0.14
            let v1 = VitalWaveSynth.alertPulseComplex(p1, seed: 313)
            let v2 = VitalWaveSynth.alertPulseComplex(p2, seed: 419) * 0.62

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

        ctx.stroke(
            secondaryPath,
            with: edgeFadedShading(color: PulsePalette.coral, alpha: 0.32, size: size),
            style: StrokeStyle(lineWidth: 1.0, lineCap: .round, lineJoin: .round)
        )
        ctx.stroke(
            primaryPath,
            with: edgeFadedShading(color: PulsePalette.coral, alpha: 0.96, size: size),
            style: StrokeStyle(lineWidth: 1.48, lineCap: .round, lineJoin: .round)
        )
    }

    /// 优雅双频流动思考波（天蓝 + 淡紫，振幅舒展）。
    private func drawThinkingDualWave(in ctx: inout GraphicsContext, size: CGSize, time: TimeInterval) {
        let midY = size.height * 0.5
        let peakAmp: CGFloat = 6.5
        let samples = max(84, Int(size.width * 1.1))
        let spatialSpan = max(1.8, Double(size.width) / 56.0)
        let scrollSpeed = 0.50
        let morphSpeed = 0.42
        let m = time * morphSpeed

        var primaryPath = Path()
        var secondaryPath = Path()

        for i in 0...samples {
            let u = Double(i) / Double(samples)
            let x = CGFloat(u) * size.width

            let w1 = u * spatialSpan - time * scrollSpeed
            let warp1 = 0.52 * VitalWaveSynth.smoothNoise1D(w1 * 1.32 + m * 0.62, seed: 11)
            let n1 = 0.72 * VitalWaveSynth.lobeWave1D(w1 * 3.4 + warp1, seed: 101)
            let n2 = 0.46 * VitalWaveSynth.lobeWave1D(w1 * 5.8 - m * 1.08, seed: 202)
            let norm1 = tanh((n1 + n2) * 1.32)

            let w2 = u * spatialSpan + time * scrollSpeed * 0.72
            let m2 = m * 0.86
            let warp2 = 0.48 * VitalWaveSynth.smoothNoise1D(w2 * 1.24 - m2 * 0.56, seed: 22)
            let s1 = 0.70 * VitalWaveSynth.lobeWave1D(w2 * 3.0 + warp2, seed: 404)
            let s2 = 0.40 * VitalWaveSynth.lobeWave1D(w2 * 5.2 + m2 * 0.92, seed: 505)
            let norm2 = tanh((s1 + s2) * 1.26) * 0.88

            let pt1 = CGPoint(x: x, y: midY - CGFloat(norm1) * peakAmp)
            let pt2 = CGPoint(x: x, y: midY - CGFloat(norm2) * peakAmp)

            if i == 0 {
                primaryPath.move(to: pt1)
                secondaryPath.move(to: pt2)
            } else {
                primaryPath.addLine(to: pt1)
                secondaryPath.addLine(to: pt2)
            }
        }

        ctx.stroke(
            secondaryPath,
            with: edgeFadedShading(color: PulsePalette.violet, alpha: 0.62, size: size),
            style: StrokeStyle(lineWidth: 1.12, lineCap: .round, lineJoin: .round)
        )
        ctx.stroke(
            primaryPath,
            with: edgeFadedShading(color: PulsePalette.sky, alpha: 0.95, size: size),
            style: StrokeStyle(lineWidth: 1.45, lineCap: .round, lineJoin: .round)
        )
    }

    /// 锐利高频工作心电波（翠绿 + 青蓝副波，带清晰 QRS 心电波峰）。
    private func drawExecutingEcgWave(
        in ctx: inout GraphicsContext,
        size: CGSize,
        time: TimeInterval,
        workers: Int,
        watch: Bool
    ) {
        let midY = size.height * 0.58
        let peakAmp: CGFloat = 7.2
        let samples = max(100, Int(size.width * 1.35))
        let cycles = max(2.2, Double(size.width) / 54.0)
        let scrollSpeed = workers > 1 ? 1.12 : 0.86

        let primaryColor = watch ? PulsePalette.warn : PulsePalette.emerald
        let secondaryColor = watch ? PulsePalette.amber : PulsePalette.sky

        var primaryPath = Path()
        var secondaryPath = Path()

        for i in 0...samples {
            let u = Double(i) / Double(samples)
            let x = CGFloat(u) * size.width

            let p1 = u * cycles - time * scrollSpeed
            let ripple = 0.045 * VitalWaveSynth.smoothNoise1D(p1 * 6.0, seed: 601)
            let v1 = VitalWaveSynth.ecgComplex(p1, seed: 701) + ripple

            let p2 = u * cycles - time * scrollSpeed - 0.08
            let v2 = VitalWaveSynth.ecgComplex(p2, seed: 709) * 0.55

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

        ctx.stroke(
            secondaryPath,
            with: edgeFadedShading(color: secondaryColor, alpha: 0.38, size: size),
            style: StrokeStyle(lineWidth: 1.0, lineCap: .round, lineJoin: .round)
        )
        ctx.stroke(
            primaryPath,
            with: edgeFadedShading(color: primaryColor, alpha: 0.96, size: size),
            style: StrokeStyle(lineWidth: 1.46, lineCap: .round, lineJoin: .round)
        )
    }

    private func drawInlineStaticTrace(
        in ctx: inout GraphicsContext,
        size: CGSize,
        color: Color,
        alpha: Double
    ) {
        let midY = size.height * 0.5
        var path = Path()
        path.move(to: CGPoint(x: 0, y: midY))
        path.addLine(to: CGPoint(x: size.width, y: midY))
        ctx.stroke(
            path,
            with: edgeFadedShading(color: color, alpha: alpha, size: size),
            style: StrokeStyle(lineWidth: 1.1, lineCap: .round)
        )
    }
}

// MARK: - 独立微型示波窗组件（保留向后兼容复用）

struct VigilPulseMonitorView: View {
    let store: PulseStore

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let width: CGFloat = 52
    private static let height: CGFloat = 20

    private var targetWorkspace: WorkspaceSummary? {
        store.selectedWorkspace ?? store.workspaces.first
    }

    private var vitalMode: VitalPulseMode {
        guard store.isConnected else { return .disconnected }

        if let ws = targetWorkspace {
            let hasPendingForWs = store.pendingInteractions.contains {
                !$0.isExpired() && PulseStore.interaction($0, belongsTo: ws)
            }
            if hasPendingForWs {
                return .waitingUser
            }
            if ws.hasVisibleRedAlert {
                return .alert
            }
            let relatedSessions = store.sessions.filter { session in
                if session.sessionId == ws.primarySessionId { return true }
                return !ws.cwd.isEmpty && session.cwd == ws.cwd
            }
            if relatedSessions.contains(where: { $0.liveState == .stalled })
                || ws.waves.contains(where: { $0.workers.contains(where: { $0.liveState == .stalled }) }) {
                return .alert
            }
            if relatedSessions.contains(where: { $0.liveState == .waitingUser })
                || ws.waves.contains(where: { $0.workers.contains(where: { $0.liveState == .waitingUser }) }) {
                return .waitingUser
            }
            if ws.isBusy && ws.waves.contains(where: \.isRunning) {
                let isExecuting = relatedSessions.contains(where: { $0.liveState == .executingTool })
                    || ws.waves.contains(where: { $0.workers.contains(where: { $0.liveState == .executingTool }) })
                if isExecuting {
                    return .executing(
                        workers: max(1, ws.liveWorkerCount),
                        watch: ws.hasVisibleAmberAlert
                    )
                }
                if ws.hasVisibleAmberAlert {
                    return .executing(workers: 1, watch: true)
                }
                return .thinking
            }
            let verified = ws.waves.first?.evidenceLevel == .verifiedPass
            return .idle(verified: verified)
        }

        if !store.pendingInteractions.isEmpty {
            return .waitingUser
        }
        if let session = store.selectedSession ?? store.sessions.first {
            switch session.liveState {
            case .stalled:
                return .alert
            case .waitingUser:
                return .waitingUser
            case .executingTool:
                return .executing(workers: 1, watch: session.projection.health == .watch)
            case .thinking, .compacting:
                return .thinking
            case .idle, .aborted:
                return .idle(verified: false)
            }
        }
        return .idle(verified: false)
    }

    private var helpSummary: String {
        if let ws = targetWorkspace, !ws.projectName.isEmpty {
            return "\(ws.projectName) · \(vitalMode.statusLabel)"
        }
        return "Vigil 生命体征 · \(vitalMode.statusLabel)"
    }

    private var borderTint: Color {
        switch vitalMode {
        case .alert:
            return PulsePalette.coral.opacity(0.38)
        case .waitingUser:
            return PulsePalette.amber.opacity(0.32)
        case .executing:
            return vitalMode.primaryTint.opacity(0.24)
        case .thinking:
            return PulsePalette.sky.opacity(0.24)
        case .idle, .disconnected:
            return Color.white.opacity(0.11)
        }
    }

    var body: some View {
        let mode = vitalMode
        let isPaused = reduceMotion || !mode.isAnimated || !store.visualExpanded
        let helpText = helpSummary
        let strokeTint = borderTint

        VitalOscilloscopeCanvas(mode: mode, isPaused: isPaused)
            .equatable()
            .frame(width: Self.width, height: Self.height)
            .background(
                RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                    .fill(Color.white.opacity(0.042))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                    .stroke(strokeTint, lineWidth: 0.85)
            )
            .help(helpText)
            .accessibilityLabel(helpText)
    }
}

// MARK: - Equatable 隔离示波画布（不持有 PulseStore，免疫 1.2s 心跳重建 TimelineView）

private struct VitalOscilloscopeCanvas: View, Equatable {
    let mode: VitalPulseMode
    let isPaused: Bool

    private static let timeOrigin: TimeInterval = Date.timeIntervalSinceReferenceDate

    var body: some View {
        TimelineView(.animation(paused: isPaused)) { context in
            let t = isPaused ? 0.0 : (context.date.timeIntervalSinceReferenceDate - Self.timeOrigin)
            Canvas { ctx, size in
                drawReticle(in: &ctx, size: size)
                switch mode {
                case .disconnected:
                    drawDisconnectedTrace(in: &ctx, size: size)
                case .idle(let verified):
                    drawIdleTrace(in: &ctx, size: size, verified: verified)
                case .thinking:
                    drawOrganicNonRepeatingWave(
                        in: &ctx,
                        size: size,
                        time: t,
                        spatialSpan: 1.0,
                        scrollSpeed: 0.55,
                        morphSpeed: 0.42,
                        peakAmp: 5.2,
                        detailWeight: 0.52,
                        boost: 1.40,
                        primaryTint: PulsePalette.sky.opacity(0.95),
                        secondaryTint: PulsePalette.violet.opacity(0.50),
                        secondaryScale: 0.86,
                        primaryLineWidth: 1.45,
                        secondaryLineWidth: 1.08
                    )
                case .executing(let workers, let watch):
                    if watch {
                        drawOrganicNonRepeatingWave(
                            in: &ctx,
                            size: size,
                            time: t,
                            spatialSpan: 1.0,
                            scrollSpeed: 0.62,
                            morphSpeed: 0.48,
                            peakAmp: 5.5,
                            detailWeight: 0.50,
                            boost: 1.38,
                            primaryTint: PulsePalette.warn.opacity(0.95),
                            secondaryTint: PulsePalette.warn.opacity(0.24),
                            secondaryScale: 0.72,
                            primaryLineWidth: 1.45,
                            secondaryLineWidth: 1.0
                        )
                    } else {
                        drawOrganicNonRepeatingWave(
                            in: &ctx,
                            size: size,
                            time: t,
                            spatialSpan: 1.0,
                            scrollSpeed: workers > 1 ? 0.92 : 0.74,
                            morphSpeed: 0.65,
                            peakAmp: workers > 1 ? 6.8 : 6.2,
                            detailWeight: 0.54,
                            boost: 1.48,
                            primaryTint: PulsePalette.emerald.opacity(0.95),
                            secondaryTint: PulsePalette.emerald.opacity(0.24),
                            secondaryScale: 0.72,
                            primaryLineWidth: 1.45,
                            secondaryLineWidth: 1.0
                        )
                    }
                case .waitingUser:
                    drawOrganicNonRepeatingWave(
                        in: &ctx,
                        size: size,
                        time: t,
                        spatialSpan: 1.0,
                        scrollSpeed: 0.68,
                        morphSpeed: 0.52,
                        peakAmp: 7.2,
                        detailWeight: 0.52,
                        boost: 1.45,
                        primaryTint: PulsePalette.amber.opacity(0.95),
                        secondaryTint: PulsePalette.amber.opacity(0.36),
                        secondaryScale: 0.80,
                        primaryLineWidth: 1.45,
                        secondaryLineWidth: 1.05
                    )
                case .alert:
                    drawOrganicNonRepeatingWave(
                        in: &ctx,
                        size: size,
                        time: t,
                        spatialSpan: 1.0,
                        scrollSpeed: 1.15,
                        morphSpeed: 0.95,
                        peakAmp: 8.3,
                        detailWeight: 0.70,
                        boost: 1.55,
                        primaryTint: PulsePalette.coral.opacity(0.96),
                        secondaryTint: PulsePalette.coral.opacity(0.32),
                        secondaryScale: 0.78,
                        primaryLineWidth: 1.48,
                        secondaryLineWidth: 1.0
                    )
                }
            }
        }
    }

    private func drawReticle(in ctx: inout GraphicsContext, size: CGSize) {
        let midY = size.height * 0.5
        var centerLine = Path()
        centerLine.move(to: CGPoint(x: 4, y: midY))
        centerLine.addLine(to: CGPoint(x: size.width - 4, y: midY))
        ctx.stroke(
            centerLine,
            with: .color(Color.white.opacity(0.055)),
            style: StrokeStyle(lineWidth: 0.6, dash: [2, 2])
        )
    }

    private func drawOrganicNonRepeatingWave(
        in ctx: inout GraphicsContext,
        size: CGSize,
        time: TimeInterval,
        spatialSpan: Double,
        scrollSpeed: Double,
        morphSpeed: Double,
        peakAmp: CGFloat,
        detailWeight: Double,
        boost: Double,
        primaryTint: Color,
        secondaryTint: Color,
        secondaryScale: Double,
        primaryLineWidth: CGFloat,
        secondaryLineWidth: CGFloat
    ) {
        let insetX: CGFloat = 4.5
        let spanW = size.width - insetX * 2
        let midY = size.height * 0.5
        let samples = 56
        let m = time * morphSpeed

        var secondaryPath = Path()
        var primaryPath = Path()

        for i in 0...samples {
            let u = Double(i) / Double(samples)
            let envelope = pow(sin(.pi * u), 0.52)
            let x = insetX + CGFloat(u) * spanW

            let w1 = u * spatialSpan - time * scrollSpeed
            let warp1 = 0.55 * VitalWaveSynth.smoothNoise1D(w1 * 1.35 + m * 0.62, seed: 11)
            let n1 = 0.72 * VitalWaveSynth.lobeWave1D(w1 * 3.8 + warp1, seed: 101)
            let n2 = detailWeight * VitalWaveSynth.lobeWave1D(w1 * 6.4 - m * 1.15, seed: 202)
            let norm1 = tanh((n1 + n2) * boost) * envelope

            let w2 = u * spatialSpan + time * scrollSpeed * 0.78
            let m2 = m * 0.86
            let warp2 = 0.50 * VitalWaveSynth.smoothNoise1D(w2 * 1.28 - m2 * 0.58, seed: 22)
            let s1 = 0.70 * VitalWaveSynth.lobeWave1D(w2 * 3.4 + warp2, seed: 404)
            let s2 = (detailWeight * 0.85) * VitalWaveSynth.lobeWave1D(w2 * 6.0 + m2 * 0.98, seed: 505)
            let norm2 = tanh((s1 + s2) * boost * 0.94) * envelope * secondaryScale

            let pt1 = CGPoint(x: x, y: midY - CGFloat(norm1) * peakAmp)
            let pt2 = CGPoint(x: x, y: midY - CGFloat(norm2) * peakAmp)

            if i == 0 {
                secondaryPath.move(to: pt2)
                primaryPath.move(to: pt1)
            } else {
                secondaryPath.addLine(to: pt2)
                primaryPath.addLine(to: pt1)
            }
        }

        ctx.stroke(
            secondaryPath,
            with: .color(secondaryTint),
            style: StrokeStyle(lineWidth: secondaryLineWidth, lineCap: .round, lineJoin: .round)
        )
        ctx.stroke(
            primaryPath,
            with: .color(primaryTint),
            style: StrokeStyle(lineWidth: primaryLineWidth, lineCap: .round, lineJoin: .round)
        )
    }

    private func drawIdleTrace(in ctx: inout GraphicsContext, size: CGSize, verified: Bool) {
        let insetX: CGFloat = 5.5
        let endX = size.width - 9.0
        let spanW = endX - insetX
        let midY = size.height * 0.52
        let samples = 30
        let lineTint = verified ? PulsePalette.emerald.opacity(0.52) : Color.white.opacity(0.28)
        let dotTint = verified ? PulsePalette.emerald.opacity(0.85) : Color.white.opacity(0.45)

        var path = Path()
        for i in 0...samples {
            let u = Double(i) / Double(samples)
            let d1 = (u - 0.44) / 0.032
            let d2 = (u - 0.50) / 0.028
            let blip = 0.28 * exp(-(d1 * d1)) - 0.13 * exp(-(d2 * d2))
            let y = midY - CGFloat(blip) * (size.height * 0.30)
            let pt = CGPoint(x: insetX + CGFloat(u) * spanW, y: y)
            if i == 0 { path.move(to: pt) } else { path.addLine(to: pt) }
        }

        ctx.stroke(
            path,
            with: .color(lineTint),
            style: StrokeStyle(lineWidth: 1.2, lineCap: .round, lineJoin: .round)
        )

        let dotCenter = CGPoint(x: endX + 2.5, y: midY)
        let dotRect = CGRect(x: dotCenter.x - 1.4, y: dotCenter.y - 1.4, width: 2.8, height: 2.8)
        ctx.fill(Path(ellipseIn: dotRect), with: .color(dotTint))
    }

    private func drawDisconnectedTrace(in ctx: inout GraphicsContext, size: CGSize) {
        let midY = size.height * 0.5
        var path = Path()
        path.move(to: CGPoint(x: 5.5, y: midY))
        path.addLine(to: CGPoint(x: size.width - 5.5, y: midY))
        ctx.stroke(
            path,
            with: .color(PulsePalette.tertiaryText.opacity(0.55)),
            style: StrokeStyle(lineWidth: 1.1, lineCap: .round, dash: [3, 2.5])
        )
    }
}
