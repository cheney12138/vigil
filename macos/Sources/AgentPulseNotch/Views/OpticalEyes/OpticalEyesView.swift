import CoreGraphics
import Foundation
import SwiftUI

// ============================================================================
// OpticalEyesView — Vigil 光学眼眸 SwiftUI 宿主视图
//
// 渲染管线：
//   - Apple Silicon / Metal 环境：OpticalEyesMetalRepresentable（透明 CAMetalLayer + 运行时编译 MSL）
//   - 极少数无 GPU 虚拟环境兜底：轻量纯 SwiftUI Canvas
//
// 性能与卫生红线：
//   - interval == nil 时不挂载 TimelineView（0 Hz 静止零唤醒、零 GPU 提交）
//   - 纯净 macOS 14+ API，零全局鼠标监听、零离屏模糊或合成组开销
//   - 眼睑与语义色彩一阶指数阻尼 (1 - exp(-7.5 * dt))、视线一阶指数阻尼 (1 - exp(-10 * dt))
//   - 空闲态通过轻量 .task 周期唤醒 ~180ms 自然眨眼（24% 概率双眨眼 + blinkPhaseOffset 错相）
// ============================================================================

private final class OpticalEyesAnimatorBox {
    var currentLid: OpticalEyeLidPose
    var currentTint: OpticalEyeTintPose
    var currentGaze: CGPoint = .zero
    var lastFrameTime: TimeInterval?

    var microSaccadeTarget: CGPoint = .zero
    var nextMicroSaccadeTime: TimeInterval = 0

    init(initialEmotion: OpticalEyeEmotion) {
        self.currentLid = initialEmotion.lidPose
        self.currentTint = initialEmotion.tintPose
    }

    struct FrameState {
        let pose: OpticalEyeLidPose
        let tint: OpticalEyeTintPose
        let gaze: CGPoint
        let timeSec: TimeInterval
        let isSettled: Bool
    }

    func needsTransition(to emotion: OpticalEyeEmotion) -> Bool {
        !currentLid.isApproximatelyEqual(to: emotion.lidPose, tolerance: 0.002)
            || !currentTint.isApproximatelyEqual(to: emotion.tintPose, tolerance: 0.004)
    }

    func step(
        now: TimeInterval,
        emotion: OpticalEyeEmotion,
        targetGazeOverride: CGPoint?,
        pointerActive: Bool,
        blinkValue: Float,
        reduceMotion: Bool
    ) -> FrameState {
        let targetLid = emotion.lidPose
        let targetTint = emotion.tintPose

        if reduceMotion {
            currentLid = targetLid
            currentTint = targetTint
            currentGaze = targetGazeOverride ?? .zero
            lastFrameTime = now
            return FrameState(pose: targetLid, tint: targetTint, gaze: currentGaze, timeSec: now, isSettled: true)
        }

        let rawDt = lastFrameTime.map { now - $0 } ?? (1.0 / 60.0)
        let dt = max(0.0, min(0.05, rawDt))
        lastFrameTime = now

        let morphFactor = Float(1.0 - exp(-7.5 * dt))
        currentLid = currentLid.lerped(toward: targetLid, factor: morphFactor)
        currentTint = currentTint.lerped(toward: targetTint, factor: morphFactor)

        let desiredGaze: CGPoint
        if emotion == .happy {
            desiredGaze = .zero
        } else if let override = targetGazeOverride, pointerActive {
            desiredGaze = override
        } else if emotion == .working {
            if now >= nextMicroSaccadeTime {
                let jitterX = Double.random(in: -0.18...0.18)
                let jitterY = Double.random(in: -0.10...0.10)
                microSaccadeTarget = CGPoint(x: jitterX, y: jitterY)
                nextMicroSaccadeTime = now + Double.random(in: 2.8...4.2)
            }
            desiredGaze = microSaccadeTarget
        } else if emotion == .waiting {
            desiredGaze = CGPoint(x: 0, y: -0.35)
        } else {
            desiredGaze = .zero
        }

        let gazeFactor = CGFloat(1.0 - exp(-10.0 * dt))
        currentGaze = CGPoint(
            x: currentGaze.x + (desiredGaze.x - currentGaze.x) * gazeFactor,
            y: currentGaze.y + (desiredGaze.y - currentGaze.y) * gazeFactor
        )

        let lidSettled = currentLid.isApproximatelyEqual(to: targetLid, tolerance: 0.002)
        let tintSettled = currentTint.isApproximatelyEqual(to: targetTint, tolerance: 0.004)
        let gazeSettled = abs(currentGaze.x - desiredGaze.x) < 0.004
            && abs(currentGaze.y - desiredGaze.y) < 0.004
        let isSettled = lidSettled && tintSettled && gazeSettled && blinkValue <= 0.001

        if lidSettled {
            currentLid = targetLid
        }
        if tintSettled {
            currentTint = targetTint
        }
        if gazeSettled {
            currentGaze = desiredGaze
        }

        return FrameState(
            pose: currentLid,
            tint: currentTint,
            gaze: currentGaze,
            timeSec: now,
            isSettled: isSettled
        )
    }

    func snapStatic(emotion: OpticalEyeEmotion) -> FrameState {
        let targetLid = emotion.lidPose
        let targetTint = emotion.tintPose
        currentLid = targetLid
        currentTint = targetTint
        if emotion == .waiting {
            currentGaze = CGPoint(x: 0, y: -0.35)
        } else {
            currentGaze = .zero
        }
        lastFrameTime = nil
        return FrameState(pose: targetLid, tint: targetTint, gaze: currentGaze, timeSec: 0, isSettled: true)
    }
}

private final class OpticalEyesBlinkBox {
    var value: Float = 0
}

public struct OpticalEyesView: View {
    public let specimen: OpticalEyeSpecimen
    public let emotion: OpticalEyeEmotion
    public let engine: OpticalEyeRenderEngine?
    public let width: CGFloat
    public let height: CGFloat
    public let isVisible: Bool
    public let gazeEnabled: Bool?
    public let blinkPhaseOffset: TimeInterval

    @Environment(\.vigilOpticalEyeEngine) private var envEngine
    @Environment(\.vigilOpticalEyesGazeEnabled) private var envGazeEnabled
    @Environment(\.vigilOpticalEyesGazeTracker) private var gazeTracker
    @Environment(\.vigilDrawerVisible) private var drawerVisible
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.displayScale) private var displayScale

    @State private var animator: OpticalEyesAnimatorBox
    @State private var blinkBox = OpticalEyesBlinkBox()
    @State private var hostBridge = OpticalEyesMetalHostBridge()
    @State private var isTransitionActive: Bool = false
    @State private var isBlinkActive: Bool = false
    @State private var transitionToken: Int = 0
    @State private var gazeCooldownActive: Bool = false
    @State private var gazeCooldownToken: Int = 0

    public init(
        specimen: OpticalEyeSpecimen,
        emotion: OpticalEyeEmotion = .idle,
        engine: OpticalEyeRenderEngine? = nil,
        width: CGFloat = 52,
        height: CGFloat = 32,
        isVisible: Bool = true,
        gazeEnabled: Bool? = nil,
        blinkPhaseOffset: TimeInterval = 0
    ) {
        self.specimen = specimen
        self.emotion = emotion
        self.engine = engine
        self.width = width
        self.height = height
        self.isVisible = isVisible
        self.gazeEnabled = gazeEnabled
        self.blinkPhaseOffset = blinkPhaseOffset
        self._animator = State(initialValue: OpticalEyesAnimatorBox(initialEmotion: emotion))
    }

    private var resolvedEngine: OpticalEyeRenderEngine {
        engine ?? envEngine
    }

    private var resolvedGazeEnabled: Bool {
        gazeEnabled ?? envGazeEnabled
    }

    private var isPointerFollowing: Bool {
        guard resolvedGazeEnabled, let tracker = gazeTracker else { return false }
        return tracker.isPointerActive
    }

    private var isTransientActive: Bool {
        let needsCatchUp = !reduceMotion
            && isVisible
            && drawerVisible
            && animator.needsTransition(to: emotion)
        return isTransitionActive || isBlinkActive || isPointerFollowing || gazeCooldownActive || needsCatchUp
    }

    private var cadenceInterval: TimeInterval? {
        OpticalEyesCadencePolicy.frameInterval(
            emotion: emotion,
            engine: resolvedEngine,
            isVisible: isVisible,
            drawerVisible: drawerVisible,
            reduceMotion: reduceMotion,
            isTransientActive: isTransientActive
        )
    }

    public var body: some View {
        let activeInterval = cadenceInterval
        let isEffectivelyVisible = isVisible && drawerVisible

        Group {
            if OpticalEyesMetalPipeline.shared.isReady {
                let shouldSyncStatic = activeInterval == nil && isEffectivelyVisible
                let baseFrame: OpticalEyesAnimatorBox.FrameState = shouldSyncStatic
                    ? animator.snapStatic(emotion: emotion)
                    : OpticalEyesAnimatorBox.FrameState(
                        pose: animator.currentLid,
                        tint: animator.currentTint,
                        gaze: animator.currentGaze,
                        timeSec: 0,
                        isSettled: true
                    )
                let baseUniforms = makeUniforms(
                    pose: baseFrame.pose,
                    tint: baseFrame.tint,
                    gaze: baseFrame.gaze,
                    blink: shouldSyncStatic ? 0 : blinkBox.value,
                    timeSec: baseFrame.timeSec
                )

                OpticalEyesMetalRepresentable(
                    uniforms: baseUniforms,
                    syncUniforms: shouldSyncStatic,
                    bridge: hostBridge
                )
                .frame(width: width, height: height)
                .allowsHitTesting(false)
                .background {
                    if let interval = activeInterval {
                        TimelineView(.animation(minimumInterval: interval)) { timeline in
                            let now = timeline.date.timeIntervalSinceReferenceDate
                            let frame = animator.step(
                                now: now,
                                emotion: emotion,
                                targetGazeOverride: resolvedGazeEnabled ? gazeTracker?.targetGaze : nil,
                                pointerActive: isPointerFollowing,
                                blinkValue: blinkBox.value,
                                reduceMotion: reduceMotion
                            )
                            let nextUniforms = makeUniforms(
                                pose: frame.pose,
                                tint: frame.tint,
                                gaze: frame.gaze,
                                blink: blinkBox.value,
                                timeSec: frame.timeSec
                            )
                            Color.clear
                                .onAppear {
                                    hostBridge.push(uniforms: nextUniforms)
                                }
                                .onChange(of: nextUniforms) { _, updated in
                                    hostBridge.push(uniforms: updated)
                                }
                        }
                    }
                }
            } else if let interval = activeInterval {
                TimelineView(.animation(minimumInterval: interval)) { timeline in
                    let now = timeline.date.timeIntervalSinceReferenceDate
                    let frame = animator.step(
                        now: now,
                        emotion: emotion,
                        targetGazeOverride: resolvedGazeEnabled ? gazeTracker?.targetGaze : nil,
                        pointerActive: isPointerFollowing,
                        blinkValue: blinkBox.value,
                        reduceMotion: reduceMotion
                    )
                    OpticalEyesFallbackCanvas(
                        specimen: specimen,
                        emotion: emotion,
                        engine: resolvedEngine,
                        pose: frame.pose,
                        tint: frame.tint,
                        gaze: frame.gaze,
                        blink: blinkBox.value
                    )
                }
            } else {
                let frame = isEffectivelyVisible
                    ? animator.snapStatic(emotion: emotion)
                    : OpticalEyesAnimatorBox.FrameState(
                        pose: animator.currentLid,
                        tint: animator.currentTint,
                        gaze: animator.currentGaze,
                        timeSec: 0,
                        isSettled: true
                    )
                OpticalEyesFallbackCanvas(
                    specimen: specimen,
                    emotion: emotion,
                    engine: resolvedEngine,
                    pose: frame.pose,
                    tint: frame.tint,
                    gaze: frame.gaze,
                    blink: 0
                )
            }
        }
        .frame(width: width, height: height)
        .allowsHitTesting(false)
        .onChange(of: emotion) { _, _ in
            guard isVisible, drawerVisible, !reduceMotion else {
                isTransitionActive = false
                return
            }
            transitionToken &+= 1
            isTransitionActive = true
        }
        .onChange(of: isPointerFollowing) { oldValue, newValue in
            if oldValue && !newValue, isVisible, drawerVisible, !reduceMotion {
                gazeCooldownToken &+= 1
                gazeCooldownActive = true
            } else if newValue {
                gazeCooldownActive = false
            }
        }
        .task(id: transitionTaskKey) {
            await runTransitionCooldown()
        }
        .task(id: gazeCooldownTaskKey) {
            await runGazeCooldown()
        }
        .task(id: blinkTaskKey) {
            await runBlinkLoop()
        }
    }

    private var transitionTaskKey: String {
        "\(transitionToken)-\(isTransitionActive)-\(reduceMotion)-\(isVisible)-\(drawerVisible)"
    }

    private var gazeCooldownTaskKey: String {
        "\(gazeCooldownToken)-\(gazeCooldownActive)-\(reduceMotion)-\(isVisible)-\(drawerVisible)"
    }

    private var blinkTaskKey: String {
        "\(emotion.rawValue)-\(isVisible)-\(drawerVisible)-\(reduceMotion)-\(blinkPhaseOffset)"
    }

    @MainActor
    private func runTransitionCooldown() async {
        guard isTransitionActive, isVisible, drawerVisible, !reduceMotion else {
            isTransitionActive = false
            return
        }
        // 一阶指数阻尼 (k = 7.5/s) 在 0.85s 后残差 < 0.0018，可安全降频回稳态
        try? await Task.sleep(for: .milliseconds(850))
        guard !Task.isCancelled else { return }
        isTransitionActive = false
    }

    @MainActor
    private func runGazeCooldown() async {
        guard gazeCooldownActive, isVisible, drawerVisible, !reduceMotion else {
            gazeCooldownActive = false
            return
        }
        // 视线回正阻尼 (k = 10/s) 在 0.56s 后收敛至静止
        try? await Task.sleep(for: .milliseconds(560))
        guard !Task.isCancelled else { return }
        gazeCooldownActive = false
    }

    @MainActor
    private func runBlinkLoop() async {
        blinkBox.value = 0
        isBlinkActive = false

        guard isVisible, drawerVisible, !reduceMotion else { return }
        guard emotion == .idle || emotion == .working || emotion == .waiting else { return }

        let initialWait = max(0.35, 2.6 + blinkPhaseOffset)
        do {
            try await Task.sleep(for: .seconds(initialWait))
            while !Task.isCancelled {
                let isDoubleBlink = Double.random(in: 0...1) < 0.24
                try await performSingleBlink()
                if isDoubleBlink {
                    try await Task.sleep(for: .milliseconds(130))
                    try await performSingleBlink()
                }
                let nextInterval = 2.6 + Double.random(in: 0...2.8)
                try await Task.sleep(for: .seconds(nextInterval))
            }
        } catch {
            blinkBox.value = 0
            isBlinkActive = false
        }
    }

    @MainActor
    private func performSingleBlink() async throws {
        isBlinkActive = true
        defer {
            blinkBox.value = 0
            isBlinkActive = false
        }

        let duration: TimeInterval = 0.18
        let start = ProcessInfo.processInfo.systemUptime
        while !Task.isCancelled {
            let elapsed = ProcessInfo.processInfo.systemUptime - start
            if elapsed >= duration {
                blinkBox.value = 0
                break
            }
            let phase = Float(elapsed / duration)
            blinkBox.value = sin(phase * .pi)
            try await Task.sleep(for: .milliseconds(8))
        }
    }

    private func makeUniforms(
        pose: OpticalEyeLidPose,
        tint: OpticalEyeTintPose,
        gaze: CGPoint,
        blink: Float,
        timeSec: TimeInterval
    ) -> OpticalEyesUniforms {
        let wrappedTime = timeSec.truncatingRemainder(dividingBy: 3600.0)
        return OpticalEyesUniforms.make(
            widthPt: Float(width),
            heightPt: Float(height),
            specimen: specimen,
            emotion: emotion,
            engine: resolvedEngine,
            dpr: Float(max(displayScale, 1)),
            timeSec: Float(wrappedTime),
            blink: blink,
            pose: pose,
            gazeX: Float(gaze.x),
            gazeY: Float(gaze.y),
            tint: tint
        )
    }
}

// MARK: - 无 GPU 虚拟环境轻量兜底 Canvas

private struct OpticalEyesFallbackCanvas: View {
    let specimen: OpticalEyeSpecimen
    let emotion: OpticalEyeEmotion
    let engine: OpticalEyeRenderEngine
    let pose: OpticalEyeLidPose
    let tint: OpticalEyeTintPose
    let gaze: CGPoint
    let blink: Float

    var body: some View {
        Canvas { context, size in
            let w = size.width
            let h = size.height
            let cy = h * 0.52
            let eyeW = w * 0.28
            let eyeH = h * 0.52
            let gap = w * 0.14
            let leftCx = w * 0.5 - gap * 0.5 - eyeW * 0.5
            let rightCx = w * 0.5 + gap * 0.5 + eyeW * 0.5

            let primaryColor = fallbackPrimaryColor
            let secondaryColor = fallbackSecondaryColor
            let openFactor = CGFloat(max(0.08, 1.0 - max(pose.topL, blink * 0.92)))
            let shiftX = gaze.x * eyeW * 0.12 + CGFloat(pose.pupilShiftX) * eyeW * 0.12
            let shiftY = gaze.y * eyeH * 0.10

            if specimen == .copilot {
                let goggleRect = CGRect(x: w * 0.08, y: h * 0.20, width: w * 0.84, height: h * 0.60)
                let gogglePath = Path(roundedRect: goggleRect, cornerRadius: h * 0.24)
                context.fill(gogglePath, with: .color(Color(red: 0.02, green: 0.03, blue: 0.06).opacity(0.84)))
                context.stroke(gogglePath, with: .color(secondaryColor.opacity(Double(pose.dim))), lineWidth: max(1.2, h * 0.06))
            }

            for side in [-1, 1] {
                let cx = side == -1 ? leftCx : rightCx
                let drawH = eyeH * openFactor
                let rect = CGRect(
                    x: cx - eyeW * 0.5 + shiftX,
                    y: cy - drawH * 0.5 + shiftY,
                    width: eyeW,
                    height: drawH
                )
                let eyeColor = (specimen == .pi && side == 1) ? secondaryColor : primaryColor
                let corner = specimen == .pi ? eyeW * 0.28 : min(eyeW, drawH) * 0.45
                let eyePath = Path(roundedRect: rect, cornerRadius: corner)
                context.fill(eyePath, with: .color(eyeColor.opacity(Double(pose.dim))))

                if specimen == .codex || specimen == .antigravity {
                    let innerW = eyeW * 0.48
                    let innerH = drawH * 0.48
                    let innerRect = CGRect(x: rect.midX - innerW * 0.5, y: rect.midY - innerH * 0.5, width: innerW, height: innerH)
                    context.fill(Path(ellipseIn: innerRect), with: .color(Color(red: 0.015, green: 0.02, blue: 0.035).opacity(0.92)))
                }
            }

            if specimen == .vigilPrime || specimen == .claudeCode || specimen == .pi {
                let dotR = max(1.5, h * 0.038)
                let dotRect = CGRect(x: w * 0.5 - dotR, y: cy - eyeH * 0.62 - dotR, width: dotR * 2, height: dotR * 2)
                let dotColor = specimen == .pi ? Color(red: 0.945, green: 0.745, blue: 0.345) : secondaryColor
                context.fill(Path(ellipseIn: dotRect), with: .color(dotColor.opacity(Double(0.92 * (1.0 - tint.sleepMix) + 0.25 * tint.sleepMix))))
            }

            if engine == .scanline {
                let pitch = h <= 24 ? 2.0 : 2.6
                var y = pitch * 0.5
                while y < h {
                    let bar = CGRect(x: 0, y: y, width: w, height: max(0.5, pitch * 0.25))
                    context.fill(Path(bar), with: .color(Color.black.opacity(0.45)))
                    y += pitch
                }
            }
        }
    }

    private var fallbackPrimaryColor: Color {
        mixedColor(hex: specimen.primaryHex, r: tint.r1, g: tint.g1, b: tint.b1, mix: tint.tintMix)
    }

    private var fallbackSecondaryColor: Color {
        mixedColor(hex: specimen.secondaryHex, r: tint.r2, g: tint.g2, b: tint.b2, mix: tint.tintMix)
    }

    private func mixedColor(hex: UInt32, r: Float, g: Float, b: Float, mix: Float) -> Color {
        let t = Double(max(0, min(1, mix)))
        let nr = Double((hex >> 16) & 0xFF) / 255.0
        let ng = Double((hex >> 8) & 0xFF) / 255.0
        let nb = Double(hex & 0xFF) / 255.0
        return Color(
            red: nr + (Double(r) - nr) * t,
            green: ng + (Double(g) - ng) * t,
            blue: nb + (Double(b) - nb) * t
        )
    }
}

// MARK: - 作用域本地指针视线采集（零全局鼠标监听）

private struct OpticalEyesGazeScopeModifier: ViewModifier {
    let tracker: OpticalEyesGazeTracker
    let enabled: Bool

    @State private var containerSize: CGSize = .zero

    // 严禁在 body 内按 enabled 做 if/else 分支：否则视觉展开/收起切换 enabled 时
    // SwiftUI 会把整棵 ExpandedDrawerView 子树销毁重建并打断开合动画。
    func body(content: Content) -> some View {
        content
            .background {
                GeometryReader { proxy in
                    Color.clear
                        .onAppear {
                            containerSize = proxy.size
                        }
                        .onChange(of: proxy.size) { _, newSize in
                            containerSize = newSize
                        }
                }
            }
            .onContinuousHover(coordinateSpace: .local) { phase in
                guard enabled else { return }
                switch phase {
                case .active(let location):
                    let w = max(containerSize.width, 1)
                    let h = max(containerSize.height, 1)
                    let nx = (location.x / w) * 2 - 1
                    let ny = (location.y / h) * 2 - 1
                    tracker.updatePointer(normalizedX: nx, normalizedY: ny, active: true)
                case .ended:
                    tracker.reset()
                }
            }
            .onChange(of: enabled) { _, isEnabled in
                if !isEnabled {
                    tracker.reset()
                }
            }
            .onDisappear {
                tracker.reset()
            }
            .environment(\.vigilOpticalEyesGazeTracker, tracker)
            .environment(\.vigilOpticalEyesGazeEnabled, enabled)
    }
}

public extension View {
    func opticalEyesGazeScope(tracker: OpticalEyesGazeTracker, enabled: Bool) -> some View {
        modifier(OpticalEyesGazeScopeModifier(tracker: tracker, enabled: enabled))
    }
}
