import CoreGraphics
import Foundation
import Observation
import SwiftUI

// ============================================================================
// OpticalEyesModels — Vigil 光学眼眸数据模型、8 态眼睑与色彩姿态、帧率策略与视线追踪器
//
// 单源真相：vigil-design-assets/optical-eyes/optical-eyes-engine.js (v1.0 FROZEN)
// 严格遵循：
//   - 零全局鼠标事件监听
//   - 零 120Hz SwiftUI body 重绘（targetGaze 标记 @ObservationIgnored）
//   - 纯净 macOS 14+ API，无离屏模糊或合成组开销
// ============================================================================

// MARK: - 角色光学标本（7 连接宿主 + 2 通用兜底原型）

public enum OpticalEyeSpecimen: Int32, CaseIterable, Identifiable, Equatable, Sendable {
    case copilot = 0
    case claudeCode = 1
    case codex = 2
    case antigravity = 3
    case pi = 4
    case workbuddy = 5
    case deepseek = 6
    case vigilPrime = 7
    case vigilLynx = 8

    public var id: Int32 { rawValue }

    public var slug: String {
        switch self {
        case .copilot: return "copilot"
        case .claudeCode: return "claude-code"
        case .codex: return "codex"
        case .antigravity: return "antigravity"
        case .pi: return "pi"
        case .workbuddy: return "workbuddy"
        case .deepseek: return "dsh"
        case .vigilPrime: return "vigil-prime"
        case .vigilLynx: return "vigil-lynx"
        }
    }

    public var displayName: String {
        switch self {
        case .copilot: return "GitHub Copilot"
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .antigravity: return "Antigravity"
        case .pi: return "Pi"
        case .workbuddy: return "WorkBuddy"
        case .deepseek: return "DeepSeek"
        case .vigilPrime: return "守望原型 · Prime"
        case .vigilLynx: return "警觉猫瞳 · Lynx"
        }
    }

    public var primaryHex: UInt32 {
        switch self {
        case .copilot: return 0x6E8BFF
        case .claudeCode: return 0xDF7D5C
        case .codex: return 0xFCFCFA
        case .antigravity: return 0x389EFF
        case .pi: return 0xF09082
        case .workbuddy: return 0x10D4A2
        case .deepseek: return 0x4D6BFE
        case .vigilPrime: return 0xEDF1F7
        case .vigilLynx: return 0xE2AA50
        }
    }

    public var secondaryHex: UInt32 {
        switch self {
        case .copilot: return 0xE6EEF9
        case .claudeCode: return 0xFAD4C2
        case .codex: return 0x7A8291
        case .antigravity: return 0xFFCE34
        case .pi: return 0x4D9ABF
        case .workbuddy: return 0xE4FFF7
        case .deepseek: return 0x96B0FF
        case .vigilPrime: return 0xE7635B
        case .vigilLynx: return 0xF6E2B8
        }
    }

    public var summary: String {
        switch self {
        case .copilot:
            return "一体式全景飞行员护目镜（连续顶缘 + 底部倒 U 鼻梁凹弧 + 镜面微光），内藏电光蓝双竖瞳。"
        case .claudeCode:
            return "温润暖陶微弧双眸，把 Anthropic 星芒收束成眉心一点微光守印。"
        case .codex:
            return "莫比乌斯双折瓷环：两道 180° 切线错位厚瓷带围出纯黑六角瞳，内嵌 10:30 倾斜柔光箱眼神光。"
        case .antigravity:
            return "无桥曜石极光星镜：平顶抽象墨镜切角配对称 Google 四色极光细边，深黑镜腔悬浮纯白 ✦ 星瞳。"
        case .pi:
            return "左珊瑚红、右海蓝异色超椭圆双眸，眉心悬一枚暖金微方点集齐三色基因。"
        case .workbuddy:
            return "外倾双色机能猫耳（暗调内耳凹面）配微挑薄荷光眸与克制仿生垂直微狭缝核。"
        case .deepseek:
            return "提取原生蓝鲸上扬尾鳍弧与微笑下缘曲线，外角轻挑配深海冷白眼点。"
        case .vigilPrime:
            return "纯白微弧光学双眸，眉心正中一点克制朱砂守心光点。"
        case .vigilLynx:
            return "微挑锐角光眸与垂直狭缝瞳核，突出审视与盯梢直觉。"
        }
    }

    public static func resolve(
        agentType: String,
        fallback: OpticalEyeFallbackArchetype = .prime
    ) -> OpticalEyeSpecimen {
        let recognized = AgentLogoView.isRecognizedBrand(agentType: agentType)
        return resolve(
            brand: AgentBrand(agentType: agentType),
            isRecognized: recognized,
            fallback: fallback
        )
    }

    public static func resolve(
        brand: AgentBrand,
        isRecognized: Bool = true,
        fallback: OpticalEyeFallbackArchetype = .prime
    ) -> OpticalEyeSpecimen {
        guard isRecognized else {
            return fallback == .lynx ? .vigilLynx : .vigilPrime
        }
        switch brand {
        case .copilot: return .copilot
        case .claude: return .claudeCode
        case .codex: return .codex
        case .gemini: return .antigravity
        case .pi: return .pi
        case .workbuddy: return .workbuddy
        case .dsh: return .deepseek
        }
    }
}

// MARK: - 物理眼睑姿态（精确 1:1 对齐 getEmotionPose）

public struct OpticalEyeLidPose: Equatable, Hashable, Sendable {
    public var topL: Float
    public var topR: Float
    public var botL: Float
    public var botR: Float
    public var slopeL: Float
    public var slopeR: Float
    public var botArc: Float
    public var pupilScale: Float
    public var pupilShiftX: Float
    public var slit: Float
    public var dim: Float

    public init(
        topL: Float,
        topR: Float,
        botL: Float,
        botR: Float,
        slopeL: Float,
        slopeR: Float,
        botArc: Float,
        pupilScale: Float,
        pupilShiftX: Float,
        slit: Float,
        dim: Float
    ) {
        self.topL = topL
        self.topR = topR
        self.botL = botL
        self.botR = botR
        self.slopeL = slopeL
        self.slopeR = slopeR
        self.botArc = botArc
        self.pupilScale = pupilScale
        self.pupilShiftX = pupilShiftX
        self.slit = slit
        self.dim = dim
    }

    public func lerped(toward target: OpticalEyeLidPose, factor: Float) -> OpticalEyeLidPose {
        let t = max(0, min(1, factor))
        return OpticalEyeLidPose(
            topL: topL + (target.topL - topL) * t,
            topR: topR + (target.topR - topR) * t,
            botL: botL + (target.botL - botL) * t,
            botR: botR + (target.botR - botR) * t,
            slopeL: slopeL + (target.slopeL - slopeL) * t,
            slopeR: slopeR + (target.slopeR - slopeR) * t,
            botArc: botArc + (target.botArc - botArc) * t,
            pupilScale: pupilScale + (target.pupilScale - pupilScale) * t,
            pupilShiftX: pupilShiftX + (target.pupilShiftX - pupilShiftX) * t,
            slit: slit + (target.slit - slit) * t,
            dim: dim + (target.dim - dim) * t
        )
    }

    public func isApproximatelyEqual(to other: OpticalEyeLidPose, tolerance: Float = 0.002) -> Bool {
        abs(topL - other.topL) <= tolerance
            && abs(topR - other.topR) <= tolerance
            && abs(botL - other.botL) <= tolerance
            && abs(botR - other.botR) <= tolerance
            && abs(slopeL - other.slopeL) <= tolerance
            && abs(slopeR - other.slopeR) <= tolerance
            && abs(botArc - other.botArc) <= tolerance
            && abs(pupilScale - other.pupilScale) <= tolerance
            && abs(pupilShiftX - other.pupilShiftX) <= tolerance
            && abs(slit - other.slit) <= tolerance
            && abs(dim - other.dim) <= tolerance
    }
}

// MARK: - 连续语义色彩过渡姿态（防泥泞黑灰交叉渐变）

public struct OpticalEyeTintPose: Equatable, Hashable, Sendable {
    public var r1: Float
    public var g1: Float
    public var b1: Float
    public var tintMix: Float
    public var r2: Float
    public var g2: Float
    public var b2: Float
    public var sleepMix: Float

    public static let native = OpticalEyeTintPose(
        r1: 0, g1: 0, b1: 0, tintMix: 0,
        r2: 0, g2: 0, b2: 0, sleepMix: 0
    )

    public init(
        r1: Float,
        g1: Float,
        b1: Float,
        tintMix: Float,
        r2: Float,
        g2: Float,
        b2: Float,
        sleepMix: Float
    ) {
        self.r1 = r1
        self.g1 = g1
        self.b1 = b1
        self.tintMix = tintMix
        self.r2 = r2
        self.g2 = g2
        self.b2 = b2
        self.sleepMix = sleepMix
    }

    public static func fromHex(
        primary: UInt32,
        secondary: UInt32,
        tintMix: Float,
        sleepMix: Float
    ) -> OpticalEyeTintPose {
        OpticalEyeTintPose(
            r1: Float((primary >> 16) & 0xFF) / 255.0,
            g1: Float((primary >> 8) & 0xFF) / 255.0,
            b1: Float(primary & 0xFF) / 255.0,
            tintMix: tintMix,
            r2: Float((secondary >> 16) & 0xFF) / 255.0,
            g2: Float((secondary >> 8) & 0xFF) / 255.0,
            b2: Float(secondary & 0xFF) / 255.0,
            sleepMix: sleepMix
        )
    }

    public func lerped(toward target: OpticalEyeTintPose, factor: Float) -> OpticalEyeTintPose {
        let t = max(0, min(1, factor))
        let nextMix = tintMix + (target.tintMix - tintMix) * t
        let nextSleep = sleepMix + (target.sleepMix - sleepMix) * t

        // 从语义色渐回原生品牌色时，保持原语义 RGB 不变，仅衰减 tintMix，避免途经泥泞黑灰
        if target.tintMix <= 0.001 {
            return OpticalEyeTintPose(
                r1: r1, g1: g1, b1: b1, tintMix: nextMix,
                r2: r2, g2: g2, b2: b2, sleepMix: nextSleep
            )
        }

        // 从原生品牌色渐入语义色时，立即采纳目标 RGB，仅平滑拉升 tintMix
        if tintMix <= 0.001 && target.tintMix > 0.001 {
            return OpticalEyeTintPose(
                r1: target.r1, g1: target.g1, b1: target.b1, tintMix: nextMix,
                r2: target.r2, g2: target.g2, b2: target.b2, sleepMix: nextSleep
            )
        }

        // 两种语义色互切时同时插值 RGB 与 tintMix
        return OpticalEyeTintPose(
            r1: r1 + (target.r1 - r1) * t,
            g1: g1 + (target.g1 - g1) * t,
            b1: b1 + (target.b1 - b1) * t,
            tintMix: nextMix,
            r2: r2 + (target.r2 - r2) * t,
            g2: g2 + (target.g2 - g2) * t,
            b2: b2 + (target.b2 - b2) * t,
            sleepMix: nextSleep
        )
    }

    public func isApproximatelyEqual(to other: OpticalEyeTintPose, tolerance: Float = 0.004) -> Bool {
        guard abs(tintMix - other.tintMix) <= tolerance,
              abs(sleepMix - other.sleepMix) <= tolerance else {
            return false
        }
        if tintMix <= 0.002 && other.tintMix <= 0.002 {
            return true
        }
        return abs(r1 - other.r1) <= tolerance
            && abs(g1 - other.g1) <= tolerance
            && abs(b1 - other.b1) <= tolerance
            && abs(r2 - other.r2) <= tolerance
            && abs(g2 - other.g2) <= tolerance
            && abs(b2 - other.b2) <= tolerance
    }
}

// MARK: - 8 态语义情绪

public enum OpticalEyeEmotion: Int32, CaseIterable, Identifiable, Equatable, Sendable {
    case idle = 0
    case working = 1
    case waiting = 2
    case alert = 3
    case suspicious = 4
    case verified = 5
    case sleep = 6
    case happy = 7

    public var id: Int32 { rawValue }

    public var code: String {
        switch self {
        case .idle: return "IDLE"
        case .working: return "WORKING"
        case .waiting: return "WAITING"
        case .alert: return "ALERT"
        case .suspicious: return "SUSPICIOUS"
        case .verified: return "VERIFIED"
        case .sleep: return "SLEEP"
        case .happy: return "HAPPY"
        }
    }

    public var label: String {
        switch self {
        case .idle: return "值守"
        case .working: return "执行"
        case .waiting: return "待批"
        case .alert: return "急刹"
        case .suspicious: return "抓作弊"
        case .verified: return "验真"
        case .sleep: return "休眠"
        case .happy: return "开心"
        }
    }

    public var lidPose: OpticalEyeLidPose {
        switch self {
        case .idle:
            return OpticalEyeLidPose(
                topL: 0.06, topR: 0.06,
                botL: 0.0, botR: 0.0,
                slopeL: 0.0, slopeR: 0.0,
                botArc: 0.05,
                pupilScale: 1.0, pupilShiftX: 0.0,
                slit: 0.0, dim: 0.92
            )
        case .working:
            return OpticalEyeLidPose(
                topL: 0.14, topR: 0.14,
                botL: 0.04, botR: 0.04,
                slopeL: 0.04, slopeR: 0.04,
                botArc: 0.04,
                pupilScale: 0.96, pupilShiftX: 0.0,
                slit: 0.0, dim: 1.0
            )
        case .waiting:
            return OpticalEyeLidPose(
                topL: 0.0, topR: 0.0,
                botL: 0.0, botR: 0.0,
                slopeL: -0.05, slopeR: -0.05,
                botArc: 0.02,
                pupilScale: 1.08, pupilShiftX: 0.0,
                slit: 0.0, dim: 1.0
            )
        case .alert:
            return OpticalEyeLidPose(
                topL: 0.24, topR: 0.24,
                botL: 0.08, botR: 0.08,
                slopeL: 0.34, slopeR: 0.34,
                botArc: 0.0,
                pupilScale: 0.78, pupilShiftX: 0.0,
                slit: 0.4, dim: 1.0
            )
        case .suspicious:
            return OpticalEyeLidPose(
                topL: 0.44, topR: 0.24,
                botL: 0.12, botR: 0.06,
                slopeL: 0.02, slopeR: -0.10,
                botArc: 0.0,
                pupilScale: 0.90, pupilShiftX: 0.36,
                slit: 0.0, dim: 1.0
            )
        case .verified:
            return OpticalEyeLidPose(
                topL: 0.06, topR: 0.06,
                botL: 0.0, botR: 0.0,
                slopeL: 0.0, slopeR: 0.0,
                botArc: 0.78,
                pupilScale: 0.0, pupilShiftX: 0.0,
                slit: 0.0, dim: 1.0
            )
        case .sleep:
            return OpticalEyeLidPose(
                topL: 0.88, topR: 0.88,
                botL: 0.04, botR: 0.04,
                slopeL: 0.0, slopeR: 0.0,
                botArc: -0.22,
                pupilScale: 0.0, pupilShiftX: 0.0,
                slit: 0.0, dim: 0.46
            )
        case .happy:
            return OpticalEyeLidPose(
                topL: 0.04, topR: 0.04,
                botL: 0.02, botR: 0.02,
                slopeL: -0.06, slopeR: -0.06,
                botArc: 0.72,
                pupilScale: 0.0, pupilShiftX: 0.0,
                slit: 0.0, dim: 1.0
            )
        }
    }

    public var tintPose: OpticalEyeTintPose {
        switch self {
        case .alert:
            return .fromHex(primary: 0xE7635B, secondary: 0xF6A5A0, tintMix: 1.0, sleepMix: 0.0)
        case .waiting:
            return .fromHex(primary: 0xE2AA50, secondary: 0xF6D8A0, tintMix: 1.0, sleepMix: 0.0)
        case .verified:
            return .fromHex(primary: 0x4BC48A, secondary: 0xA3EAC6, tintMix: 1.0, sleepMix: 0.0)
        case .sleep:
            return OpticalEyeTintPose(
                r1: 0, g1: 0, b1: 0, tintMix: 0.0,
                r2: 0, g2: 0, b2: 0, sleepMix: 1.0
            )
        case .idle, .working, .suspicious, .happy:
            return .native
        }
    }
}

// MARK: - 自适应帧率策略（§6.3）

public enum OpticalEyesCadencePolicy {
    public static func frameInterval(
        emotion: OpticalEyeEmotion,
        engine: OpticalEyeRenderEngine,
        isVisible: Bool,
        drawerVisible: Bool,
        reduceMotion: Bool,
        isTransientActive: Bool
    ) -> TimeInterval? {
        guard isVisible, drawerVisible, !reduceMotion else {
            return nil
        }
        if isTransientActive {
            return 1.0 / 120.0
        }
        switch emotion {
        case .working, .alert, .waiting:
            return engine == .scanline ? (1.0 / 30.0) : (1.0 / 12.0)
        case .idle, .verified, .sleep, .suspicious, .happy:
            return nil
        }
    }
}

// MARK: - 三域按需视线追踪器（§6.4，零全局监听、零 120Hz body 重绘）

@MainActor
@Observable
public final class OpticalEyesGazeTracker {
    /// 仅悬停进出翻转一次，用来唤醒/休眠 TimelineView。
    public private(set) var isPointerActive: Bool = false

    /// 120Hz 指针移动只写入此处，绝对不触发 SwiftUI body 重绘。
    @ObservationIgnored public private(set) var targetGaze: CGPoint = .zero

    /// 最近一次指针更新的单调时钟（uptime）。
    @ObservationIgnored public private(set) var lastUpdateUptime: TimeInterval = 0

    public init() {}

    public func updatePointer(normalizedX: CGFloat, normalizedY: CGFloat, active: Bool) {
        let clampedX = Self.clampUnit(normalizedX)
        let clampedY = Self.clampUnit(normalizedY)
        targetGaze = CGPoint(x: clampedX, y: clampedY)
        lastUpdateUptime = ProcessInfo.processInfo.systemUptime
        if isPointerActive != active {
            isPointerActive = active
        }
    }

    public func reset() {
        targetGaze = .zero
        lastUpdateUptime = ProcessInfo.processInfo.systemUptime
        if isPointerActive {
            isPointerActive = false
        }
    }

    private static func clampUnit(_ value: CGFloat) -> CGFloat {
        guard value.isFinite else { return 0 }
        return max(-1, min(1, value))
    }
}

// MARK: - EnvironmentValues 注入

private struct VigilOpticalEyeEngineKey: EnvironmentKey {
    static let defaultValue: OpticalEyeRenderEngine = .scanline
}

private struct VigilOpticalEyeFallbackArchetypeKey: EnvironmentKey {
    static let defaultValue: OpticalEyeFallbackArchetype = .prime
}

private struct VigilOpticalEyesGazeEnabledKey: EnvironmentKey {
    static let defaultValue: Bool = true
}

private struct VigilOpticalEyesGazeTrackerKey: EnvironmentKey {
    static let defaultValue: OpticalEyesGazeTracker? = nil
}

public extension EnvironmentValues {
    var vigilOpticalEyeEngine: OpticalEyeRenderEngine {
        get { self[VigilOpticalEyeEngineKey.self] }
        set { self[VigilOpticalEyeEngineKey.self] = newValue }
    }

    var vigilOpticalEyeFallbackArchetype: OpticalEyeFallbackArchetype {
        get { self[VigilOpticalEyeFallbackArchetypeKey.self] }
        set { self[VigilOpticalEyeFallbackArchetypeKey.self] = newValue }
    }

    var vigilOpticalEyesGazeEnabled: Bool {
        get { self[VigilOpticalEyesGazeEnabledKey.self] }
        set { self[VigilOpticalEyesGazeEnabledKey.self] = newValue }
    }

    var vigilOpticalEyesGazeTracker: OpticalEyesGazeTracker? {
        get { self[VigilOpticalEyesGazeTrackerKey.self] }
        set { self[VigilOpticalEyesGazeTrackerKey.self] = newValue }
    }
}
