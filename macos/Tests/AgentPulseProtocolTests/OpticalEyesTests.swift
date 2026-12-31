import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class OpticalEyesTests: XCTestCase {

    // MARK: - 1. 9 款光学眼眸标本路由与兜底原型分流

    func testAllNineSpecimensRoutingAndFallbackArchetype() {
        XCTAssertEqual(OpticalEyeSpecimen.allCases.count, 9)

        let knownMappings: [(String, OpticalEyeSpecimen)] = [
            ("copilot", .copilot),
            ("github-copilot", .copilot),
            ("claude-code", .claudeCode),
            ("claude", .claudeCode),
            ("codex", .codex),
            ("antigravity", .antigravity),
            ("gemini", .antigravity),
            ("pi", .pi),
            ("pi-coding-agent", .pi),
            ("workbuddy", .workbuddy),
            ("dsh", .deepseek),
            ("deepseek", .deepseek),
            ("deepseek-harness", .deepseek),
        ]

        for (agentType, expected) in knownMappings {
            XCTAssertEqual(
                OpticalEyeSpecimen.resolve(agentType: agentType, fallback: .prime),
                expected,
                "\(agentType) 在 prime 兜底策略下仍应路由到 \(expected)"
            )
            XCTAssertEqual(
                OpticalEyeSpecimen.resolve(agentType: agentType, fallback: .lynx),
                expected,
                "\(agentType) 在 lynx 兜底策略下仍应路由到 \(expected)"
            )
        }

        let unknownHosts = ["opencode", "qwen-code", "goose", "kilo-code", "otel-agent-1", "custom-agent"]
        for host in unknownHosts {
            XCTAssertEqual(
                OpticalEyeSpecimen.resolve(agentType: host, fallback: .prime),
                .vigilPrime,
                "未知 OTLP 宿主 \(host) 在 .prime 下应路由到 .vigilPrime"
            )
            XCTAssertEqual(
                OpticalEyeSpecimen.resolve(agentType: host, fallback: .lynx),
                .vigilLynx,
                "未知 OTLP 宿主 \(host) 在 .lynx 下应路由到 .vigilLynx"
            )
        }

        XCTAssertEqual(
            OpticalEyeSpecimen.resolve(brand: .pi, isRecognized: false, fallback: .prime),
            .vigilPrime
        )
        XCTAssertEqual(
            OpticalEyeSpecimen.resolve(brand: .pi, isRecognized: false, fallback: .lynx),
            .vigilLynx
        )

        XCTAssertEqual(OpticalEyeRenderEngine.scanline.shaderModeValue, 0)
        XCTAssertEqual(OpticalEyeRenderEngine.dotMatrix.shaderModeValue, 1)
    }

    // MARK: - 2. 8 态语义情绪眼睑参数差异、色彩平滑过渡与一阶阻尼收敛

    func testAllSevenEmotionsLidPosesAndDampingConvergence() {
        XCTAssertEqual(OpticalEyeEmotion.allCases.count, 8)

        let poses = Dictionary(uniqueKeysWithValues: OpticalEyeEmotion.allCases.map { ($0, $0.lidPose) })

        // 不同情绪的眼睑姿态应具有明确区分度
        XCTAssertEqual(Set(poses.values).count, 8, "8 种情绪（含悬停开心）的眼睑姿态必须互不相同")

        let idle = OpticalEyeEmotion.idle.lidPose
        let alert = OpticalEyeEmotion.alert.lidPose
        let suspicious = OpticalEyeEmotion.suspicious.lidPose
        let verified = OpticalEyeEmotion.verified.lidPose
        let happy = OpticalEyeEmotion.happy.lidPose
        let sleep = OpticalEyeEmotion.sleep.lidPose

        // alert 紧压上睑且瞳孔收缩、带斜切与狭缝
        XCTAssertGreaterThan(alert.topL, idle.topL)
        XCTAssertGreaterThan(alert.slopeL, 0.25)
        XCTAssertLessThan(alert.pupilScale, idle.pupilScale)
        XCTAssertGreaterThan(alert.slit, 0.2)

        // suspicious 单侧挑眉不对称且瞳孔侧移
        XCTAssertNotEqual(suspicious.topL, suspicious.topR)
        XCTAssertNotEqual(suspicious.pupilShiftX, 0)

        // verified 笑弧上扬且无瞳孔
        XCTAssertGreaterThan(verified.botArc, 0.5)
        XCTAssertEqual(verified.pupilScale, 0)

        // happy 原色开心弯月笑眼：保留原生品牌色（tintMix == 0）且饱满笑弧 + 轻扬眉角
        XCTAssertGreaterThanOrEqual(happy.botArc, 0.70)
        XCTAssertLessThan(happy.slopeL, 0)
        XCTAssertEqual(happy.pupilScale, 0)
        XCTAssertEqual(OpticalEyeEmotion.happy.tintPose.tintMix, 0, accuracy: 0.0001)
        XCTAssertEqual(OpticalEyeEmotion.happy.tintPose.sleepMix, 0, accuracy: 0.0001)

        // 色彩平滑交叉渐变防泥泞验证：从 verified 绿渐回 happy 原生色时，RGB 应保持原翡翠色只衰减 tintMix
        let midFadeToNative = OpticalEyeEmotion.verified.tintPose.lerped(
            toward: OpticalEyeEmotion.happy.tintPose,
            factor: 0.5
        )
        XCTAssertEqual(midFadeToNative.tintMix, 0.5, accuracy: 0.001)
        XCTAssertEqual(midFadeToNative.r1, OpticalEyeEmotion.verified.tintPose.r1, accuracy: 0.001)
        XCTAssertEqual(midFadeToNative.g1, OpticalEyeEmotion.verified.tintPose.g1, accuracy: 0.001)
        XCTAssertEqual(midFadeToNative.b1, OpticalEyeEmotion.verified.tintPose.b1, accuracy: 0.001)

        // 从 idle 原生色渐入 alert 红色时，应立刻采纳目标红 RGB 并仅平滑抬升 tintMix
        let midFadeToAlert = OpticalEyeEmotion.idle.tintPose.lerped(
            toward: OpticalEyeEmotion.alert.tintPose,
            factor: 0.5
        )
        XCTAssertEqual(midFadeToAlert.tintMix, 0.5, accuracy: 0.001)
        XCTAssertEqual(midFadeToAlert.r1, OpticalEyeEmotion.alert.tintPose.r1, accuracy: 0.001)
        XCTAssertEqual(midFadeToAlert.g1, OpticalEyeEmotion.alert.tintPose.g1, accuracy: 0.001)

        // sleep 眼睑闭合且明显压暗
        XCTAssertGreaterThan(sleep.topL, 0.8)
        XCTAssertLessThan(sleep.dim, 0.5)
        XCTAssertEqual(sleep.pupilScale, 0)

        // 一阶指数阻尼迭代收敛验证
        let dt = 1.0 / 60.0
        let factor = Float(1.0 - exp(-7.5 * dt))
        var current = idle
        for _ in 0..<120 {
            current = current.lerped(toward: alert, factor: factor)
        }
        XCTAssertTrue(
            current.isApproximatelyEqual(to: alert, tolerance: 0.002),
            "120 帧阻尼迭代后应收敛到目标 alert 姿态"
        )

        // 边界 clamp 验证
        XCTAssertEqual(idle.lerped(toward: verified, factor: -0.5), idle)
        XCTAssertEqual(idle.lerped(toward: verified, factor: 1.5), verified)
    }

    // MARK: - 3. 自适应帧率策略（0 Hz 空闲 / 120 Hz 瞬态 / 双引擎运行态）

    func testAdaptiveCadencePolicyZeroHzIdleAndProMotionTransient() throws {
        // 不可见 / 抽屉收起 / Reduce Motion 一律 0 Hz (nil)
        for emotion in OpticalEyeEmotion.allCases {
            for engine in OpticalEyeRenderEngine.allCases {
                XCTAssertNil(
                    OpticalEyesCadencePolicy.frameInterval(
                        emotion: emotion,
                        engine: engine,
                        isVisible: false,
                        drawerVisible: true,
                        reduceMotion: false,
                        isTransientActive: true
                    )
                )
                XCTAssertNil(
                    OpticalEyesCadencePolicy.frameInterval(
                        emotion: emotion,
                        engine: engine,
                        isVisible: true,
                        drawerVisible: false,
                        reduceMotion: false,
                        isTransientActive: true
                    )
                )
                XCTAssertNil(
                    OpticalEyesCadencePolicy.frameInterval(
                        emotion: emotion,
                        engine: engine,
                        isVisible: true,
                        drawerVisible: true,
                        reduceMotion: true,
                        isTransientActive: true
                    )
                )
            }
        }

        // 静止 Idle / Sleep / Verified / Suspicious 均为 0 Hz (nil)
        for quietEmotion in [OpticalEyeEmotion.idle, .sleep, .verified, .suspicious] {
            for engine in OpticalEyeRenderEngine.allCases {
                XCTAssertNil(
                    OpticalEyesCadencePolicy.frameInterval(
                        emotion: quietEmotion,
                        engine: engine,
                        isVisible: true,
                        drawerVisible: true,
                        reduceMotion: false,
                        isTransientActive: false
                    ),
                    "\(quietEmotion.code) 在静止态应保持 0 Hz"
                )
            }
        }

        // 瞬态（眨眼 / 悬停跟随 / 情绪切换）直拉 120 Hz ProMotion
        let transientInterval = OpticalEyesCadencePolicy.frameInterval(
            emotion: .idle,
            engine: .dotMatrix,
            isVisible: true,
            drawerVisible: true,
            reduceMotion: false,
            isTransientActive: true
        )
        XCTAssertEqual(try XCTUnwrap(transientInterval), 1.0 / 120.0, accuracy: 0.0001)

        // 运行态：Scanline 30 Hz，DotMatrix 12 Hz
        for activeEmotion in [OpticalEyeEmotion.working, .alert, .waiting] {
            let scanline = OpticalEyesCadencePolicy.frameInterval(
                emotion: activeEmotion,
                engine: .scanline,
                isVisible: true,
                drawerVisible: true,
                reduceMotion: false,
                isTransientActive: false
            )
            XCTAssertEqual(try XCTUnwrap(scanline), 1.0 / 30.0, accuracy: 0.0001)

            let dotMatrix = OpticalEyesCadencePolicy.frameInterval(
                emotion: activeEmotion,
                engine: .dotMatrix,
                isVisible: true,
                drawerVisible: true,
                reduceMotion: false,
                isTransientActive: false
            )
            XCTAssertEqual(try XCTUnwrap(dotMatrix), 1.0 / 12.0, accuracy: 0.0001)
        }
    }

    // MARK: - 4. 按需视线追踪器限幅与重置（零全局监听）

    @MainActor
    func testGazeTrackerClampingAndResetWithoutGlobalMonitor() {
        let tracker = OpticalEyesGazeTracker()
        XCTAssertFalse(tracker.isPointerActive)
        XCTAssertEqual(tracker.targetGaze, .zero)

        // 越界输入严格限幅在 [-1, 1]
        tracker.updatePointer(normalizedX: 2.5, normalizedY: -3.2, active: true)
        XCTAssertTrue(tracker.isPointerActive)
        XCTAssertEqual(tracker.targetGaze.x, 1.0, accuracy: 0.0001)
        XCTAssertEqual(tracker.targetGaze.y, -1.0, accuracy: 0.0001)

        // 非有限数值归零保护
        tracker.updatePointer(normalizedX: .nan, normalizedY: .infinity, active: true)
        XCTAssertEqual(tracker.targetGaze.x, 0.0, accuracy: 0.0001)
        XCTAssertEqual(tracker.targetGaze.y, 0.0, accuracy: 0.0001)

        // 正常坐标透传
        tracker.updatePointer(normalizedX: -0.42, normalizedY: 0.65, active: true)
        XCTAssertEqual(tracker.targetGaze.x, -0.42, accuracy: 0.0001)
        XCTAssertEqual(tracker.targetGaze.y, 0.65, accuracy: 0.0001)

        // 失活与重置
        tracker.updatePointer(normalizedX: 0.2, normalizedY: -0.1, active: false)
        XCTAssertFalse(tracker.isPointerActive)

        tracker.updatePointer(normalizedX: 0.8, normalizedY: 0.7, active: true)
        tracker.reset()
        XCTAssertFalse(tracker.isPointerActive)
        XCTAssertEqual(tracker.targetGaze, .zero)
    }

    // MARK: - 5. PulseStore 三个光学眼眸偏好读写、持久化与重置

    @MainActor
    func testPulseStoreOpticalEyesPreferencesPersistAndReset() {
        let suiteName = "OpticalEyesPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(userDefaults: defaults)
        XCTAssertEqual(store.opticalEyeRenderEngine, .scanline)
        XCTAssertEqual(store.opticalEyeFallbackArchetype, .prime)
        XCTAssertTrue(store.opticalEyesGazeEnabled)

        store.setOpticalEyeRenderEngine(.dotMatrix)
        store.setOpticalEyeFallbackArchetype(.lynx)
        store.setOpticalEyesGazeEnabled(false)

        XCTAssertEqual(store.opticalEyeRenderEngine, .dotMatrix)
        XCTAssertEqual(store.opticalEyeFallbackArchetype, .lynx)
        XCTAssertFalse(store.opticalEyesGazeEnabled)

        // 重新构造实例验证持久化生效
        let reloaded = PulseStore(userDefaults: defaults)
        XCTAssertEqual(reloaded.opticalEyeRenderEngine, .dotMatrix)
        XCTAssertEqual(reloaded.opticalEyeFallbackArchetype, .lynx)
        XCTAssertFalse(reloaded.opticalEyesGazeEnabled)

        // 恢复默认设置
        reloaded.resetPreferencesToDefaults()
        XCTAssertEqual(reloaded.opticalEyeRenderEngine, .scanline)
        XCTAssertEqual(reloaded.opticalEyeFallbackArchetype, .prime)
        XCTAssertTrue(reloaded.opticalEyesGazeEnabled)

        let afterReset = PulseStore(userDefaults: defaults)
        XCTAssertEqual(afterReset.opticalEyeRenderEngine, .scanline)
        XCTAssertEqual(afterReset.opticalEyeFallbackArchetype, .prime)
        XCTAssertTrue(afterReset.opticalEyesGazeEnabled)
    }

    // MARK: - 6. Metal 运行时着色管线编译与全部 9 款 × 双引擎离屏像素验证

    func testMetalRuntimePipelineCompilesAndRendersAllNineSpecimensOffscreen() {
        let pipeline = OpticalEyesMetalPipeline.shared
        XCTAssertTrue(
            pipeline.isReady,
            "OpticalEyesMetalPipeline 编译/就绪失败: \(pipeline.compileErrorDescription ?? "unknown")"
        )

        for specimen in OpticalEyeSpecimen.allCases {
            for engine in OpticalEyeRenderEngine.allCases {
                let litPixels = pipeline.countLitPixelsOffscreen(
                    specimen: specimen,
                    emotion: .idle,
                    engine: engine,
                    width: 64,
                    height: 40
                )
                XCTAssertGreaterThan(
                    litPixels,
                    40,
                    "\(specimen.slug) 在 \(engine.rawValue) 引擎下点亮像素不足: \(litPixels)"
                )
            }
        }
    }

    // MARK: - 7. 关键 SwiftUI 宿主视图离屏渲染无崩溃

    @MainActor
    func testOpticalEyesViewsAndSurfacesRenderOffscreenCleanly() throws {
        let suiteName = "OpticalEyesSurfacesRenderTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(userDefaults: defaults)

        let eyeView = OpticalEyesView(
            specimen: .antigravity,
            emotion: .working,
            engine: .dotMatrix,
            width: 52,
            height: 32,
            isVisible: false
        )
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let eyeRenderer = ImageRenderer(content: eyeView)
        eyeRenderer.scale = 2.0
        XCTAssertNotNil(eyeRenderer.cgImage, "OpticalEyesView 离屏渲染失败")

        let logoView = AgentLogoView(
            agentType: "claude-code",
            isProcessing: true,
            size: 52,
            isVisible: false
        )
        .frame(width: 60, height: 60)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let logoRenderer = ImageRenderer(content: logoView)
        logoRenderer.scale = 2.0
        XCTAssertNotNil(logoRenderer.cgImage, "AgentLogoView(size: 52) 离屏渲染失败")

        let barView = SilentBarView(
            store: store,
            onExpand: {},
            onDragEnded: {}
        )
        .frame(width: 352, height: 34)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let barRenderer = ImageRenderer(content: barView)
        barRenderer.scale = 2.0
        XCTAssertNotNil(barRenderer.cgImage, "SilentBarView 离屏渲染失败")

        let stageCard = IdleYushouStageCard(
            title: "监听已就绪 · 静待 AI 开始工作",
            subtitle: "在任意项目运行 AI 编程工具后，进度与改动会实时出现在这里",
            isVisible: false,
            onCollapse: {}
        )
        .frame(width: 566)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let stageRenderer = ImageRenderer(content: stageCard)
        stageRenderer.scale = 2.0
        XCTAssertNotNil(stageRenderer.cgImage, "IdleYushouStageCard 离屏渲染失败")
    }

    // MARK: - 8. 源码卫生与旧玉守 PNG 彻底清零扫描

    func testOpticalEyesSourceHygieneAndZeroLegacyYushouPngs() throws {
        let macosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos

        let opticalEyesDir = macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/OpticalEyes")
        let fm = FileManager.default
        let enumerator = try XCTUnwrap(fm.enumerator(at: opticalEyesDir, includingPropertiesForKeys: nil))

        let forbiddenPatterns = [
            "NSEvent.addGlobalMonitorForEvents",
            ".blur(",
            ".compositingGroup(",
            "@available(macOS 26",
            "if enabled {\n            content",
        ]

        var scannedFileCount = 0
        for case let fileURL as URL in enumerator {
            guard ["swift", "metal"].contains(fileURL.pathExtension) else { continue }
            scannedFileCount += 1
            let content = try String(contentsOf: fileURL, encoding: .utf8)
            for pattern in forbiddenPatterns {
                XCTAssertFalse(
                    content.contains(pattern),
                    "\(fileURL.lastPathComponent) 不得包含禁用模式: \(pattern)"
                )
            }
        }
        XCTAssertGreaterThan(scannedFileCount, 0, "未在 OpticalEyes 目录扫描到源码文件")

        let resourcesDir = macosRoot.appendingPathComponent("Resources")
        let resourceNames = try fm.contentsOfDirectory(atPath: resourcesDir.path)

        let legacyPngs = resourceNames.filter {
            $0.hasPrefix("agent_mascot_") || $0.hasPrefix("agent_pixel_")
        }
        XCTAssertTrue(
            legacyPngs.isEmpty,
            "Resources 中仍残留旧玉守 PNG: \(legacyPngs.sorted().joined(separator: ", "))"
        )

        let requiredCompactAssets = [
            "AppIcon.icns",
            "Info.plist",
            "app_icon_ui.png",
            "menubar_icon.svg",
            "claude_logo.png",
            "codex_logo.png",
            "copilot_logo.png",
            "dsh_logo.png",
            "gemini_aurora.png",
            "workbuddy_logo.png",
        ]
        for asset in requiredCompactAssets {
            XCTAssertTrue(
                resourceNames.contains(asset),
                "必须保留的核心资源或紧凑厂商图标缺失: \(asset)"
            )
        }
    }

    // MARK: - 9. WaveCard 情绪映射防误触回归（运行中不斜睨、黄色清单提醒与历史测试失败不红眼）

    func testWaveCardOpticalEmotionNeverSquintsWhileRunningOrTurnsRedOnChecklistWarning() throws {
        // 1) 运行中 + health=.watch（写代码尚未跑测试）必须保持专注 .working，绝不能误切 .suspicious
        let runningWatchJson = """
        {
          "id": "wave-running-watch",
          "mode": "single_turn",
          "title": "思考中",
          "summary": "正在编辑文件",
          "userPrompt": "实现功能",
          "agentTypes": ["antigravity"],
          "startedAt": 1759260000000,
          "isRunning": true,
          "runningWorkerCount": 1,
          "totalWorkerCount": 1,
          "health": "watch",
          "evidenceLevel": "runtime_probed",
          "actionCount": 5,
          "mutationCount": 3,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "workers": []
        }
        """
        let runningWave = try JSONDecoder().decode(WorkWave.self, from: Data(runningWatchJson.utf8))
        XCTAssertEqual(
            WaveCard.resolveOpticalEmotion(
                for: runningWave,
                statusKind: .thinking,
                isWaitingUser: false,
                verifiedPass: false,
                hasIncompletePlanWarning: false
            ),
            .working
        )

        // 2) 结束态含历史 1 次编译失败但最终已验真通过 + 黄色清单删去提醒：应为温和琥珀 .waiting，绝不 .alert 红眼
        let checklistWarnJson = """
        {
          "id": "wave-checklist-warn",
          "mode": "single_turn",
          "title": "接入光学眼眸",
          "summary": "已完成",
          "userPrompt": "接入吧",
          "agentTypes": ["antigravity"],
          "startedAt": 1759260000000,
          "endedAt": 1759260500000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "alert",
          "evidenceLevel": "verified_pass",
          "actionCount": 12,
          "mutationCount": 8,
          "verifyPassCount": 2,
          "verifyFailCount": 1,
          "workers": []
        }
        """
        let checklistWave = try JSONDecoder().decode(WorkWave.self, from: Data(checklistWarnJson.utf8))
        XCTAssertEqual(
            WaveCard.resolveOpticalEmotion(
                for: checklistWave,
                statusKind: .verifiedPass,
                isWaitingUser: false,
                verifiedPass: true,
                hasIncompletePlanWarning: true
            ),
            .waiting
        )
        // 若用户已忽略清单提醒，则回归翡翠 .verified
        XCTAssertEqual(
            WaveCard.resolveOpticalEmotion(
                for: checklistWave,
                statusKind: .verifiedPass,
                isWaitingUser: false,
                verifiedPass: true,
                hasIncompletePlanWarning: false
            ),
            .verified
        )
        // 3) 真正终态测试失败（failingExit）才允许 .alert 红眼
        XCTAssertEqual(
            WaveCard.resolveOpticalEmotion(
                for: checklistWave,
                statusKind: .failingExit,
                isWaitingUser: false,
                verifiedPass: false,
                hasIncompletePlanWarning: false
            ),
            .alert
        )
    }

    // MARK: - 10. Metal 路径零 SwiftUI TimelineView 守卫

    func testOpticalEyesViewMetalBranchHasNoTimelineView() throws {
        let viewURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Sources/AgentPulseNotch/Views/OpticalEyes/OpticalEyesView.swift")

        let source = try String(contentsOf: viewURL, encoding: .utf8)
        let marker = "if OpticalEyesMetalPipeline.shared.isReady {"
        let startRange = try XCTUnwrap(source.range(of: marker), "未找到 Metal 管线条件分支")
        let branchSuffix = String(source[startRange.lowerBound...])
        let elseRange = try XCTUnwrap(branchSuffix.range(of: "} else {"), "未找到 Metal/Fallback 分支边界")
        let metalBranch = String(branchSuffix[..<elseRange.lowerBound])

        XCTAssertFalse(
            metalBranch.contains("TimelineView"),
            "Metal 路径严禁挂载 SwiftUI TimelineView"
        )
        XCTAssertFalse(
            metalBranch.contains("Task.sleep"),
            "Metal 路径严禁运行 Task.sleep 轮询"
        )

        // OpticalEyesView 宿主自身也不得持有 @State 逐帧可变状态
        let structMarker = "public struct OpticalEyesView: View {"
        let structRange = try XCTUnwrap(source.range(of: structMarker), "未找到 OpticalEyesView 定义")
        let structSuffix = String(source[structRange.lowerBound...])
        let fallbackMarker = "private struct OpticalEyesFallbackView: View {"
        let fallbackRange = try XCTUnwrap(structSuffix.range(of: fallbackMarker), "未找到 OpticalEyesFallbackView 隔离定义")
        let hostStructSource = String(structSuffix[..<fallbackRange.lowerBound])

        XCTAssertFalse(
            hostStructSource.contains("@State"),
            "OpticalEyesView 主宿主不得持有 @State（避免逐帧触发 SwiftUI body/layout）"
        )
        XCTAssertFalse(
            hostStructSource.contains("TimelineView"),
            "OpticalEyesView 主宿主不得包含 TimelineView"
        )
        XCTAssertFalse(
            hostStructSource.contains("Task.sleep"),
            "OpticalEyesView 主宿主不得包含 Task.sleep"
        )
    }

    // MARK: - 11. OpticalEyesMetalNSView CADisplayLink 0 Hz 静止停表、限速范围与离窗释放验证

    @MainActor
    func testMetalNSViewDisplayLinkSettlesToZeroHzAndInvalidatesOnDetach() throws {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 120, height: 80),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        let view = OpticalEyesMetalNSView(frame: NSRect(x: 0, y: 0, width: 52, height: 32))
        window.contentView?.addSubview(view)
        defer { view.removeFromSuperview() }

        func makeConfig(
            emotion: OpticalEyeEmotion,
            engine: OpticalEyeRenderEngine = .scanline,
            isVisible: Bool = true,
            drawerVisible: Bool = true,
            reduceMotion: Bool = false,
            pointerActive: Bool = false
        ) -> OpticalEyesRenderConfig {
            OpticalEyesRenderConfig(
                specimen: .claudeCode,
                emotion: emotion,
                engine: engine,
                width: 52,
                height: 32,
                displayScale: 2.0,
                isVisible: isVisible,
                drawerVisible: drawerVisible,
                reduceMotion: reduceMotion,
                gazeEnabled: true,
                pointerActive: pointerActive,
                blinkPhaseOffset: 10.0
            )
        }

        // 1) 静态情绪全部保持 0 Hz（displayLink == nil）
        for quietEmotion in [OpticalEyeEmotion.idle, .verified, .sleep, .suspicious, .happy] {
            let quietView = OpticalEyesMetalNSView(frame: NSRect(x: 0, y: 0, width: 52, height: 32))
            window.contentView?.addSubview(quietView)
            quietView.apply(config: makeConfig(emotion: quietEmotion), gazeTracker: nil)
            XCTAssertFalse(
                quietView.isDisplayLinkActive,
                "\(quietEmotion.code) 静止初始态必须保持 displayLink == nil (0 Hz)"
            )
            XCTAssertNotNil(quietView.currentUniformsForSnapshot, "首帧 Uniforms 必须同步就绪")
            quietView.removeFromSuperview()
        }

        // 2) 运行态 .working 激活 CADisplayLink 并匹配双引擎目标帧率
        view.apply(config: makeConfig(emotion: .working, engine: .scanline), gazeTracker: nil)
        XCTAssertTrue(view.isDisplayLinkActive, ".working 可见态应启动 CADisplayLink")
        XCTAssertEqual(try XCTUnwrap(view.currentCadenceInterval), 1.0 / 30.0, accuracy: 0.0001)

        view.apply(config: makeConfig(emotion: .working, engine: .dotMatrix), gazeTracker: nil)
        XCTAssertTrue(view.isDisplayLinkActive)
        XCTAssertEqual(try XCTUnwrap(view.currentCadenceInterval), 1.0 / 12.0, accuracy: 0.0001)

        // 3) 隐藏 / 抽屉收起 / Reduce Motion 立即停表回 0 Hz
        view.apply(config: makeConfig(emotion: .working, isVisible: false), gazeTracker: nil)
        XCTAssertFalse(view.isDisplayLinkActive, "isVisible=false 必须立即停止 CADisplayLink")

        view.apply(config: makeConfig(emotion: .working, isVisible: true, drawerVisible: true), gazeTracker: nil)
        XCTAssertTrue(view.isDisplayLinkActive)
        view.apply(config: makeConfig(emotion: .working, isVisible: true, drawerVisible: false), gazeTracker: nil)
        XCTAssertFalse(view.isDisplayLinkActive, "drawerVisible=false 必须立即停止 CADisplayLink")

        view.apply(config: makeConfig(emotion: .working, isVisible: true, drawerVisible: true, reduceMotion: true), gazeTracker: nil)
        XCTAssertFalse(view.isDisplayLinkActive, "reduceMotion=true 必须立即停止 CADisplayLink")

        // 4) 脱离窗口时（viewWillMove(toWindow: nil)）强制失效 CADisplayLink 防泄漏
        view.apply(config: makeConfig(emotion: .working, isVisible: true, drawerVisible: true, reduceMotion: false), gazeTracker: nil)
        XCTAssertTrue(view.isDisplayLinkActive)
        view.viewWillMove(toWindow: nil)
        XCTAssertFalse(view.isDisplayLinkActive, "viewWillMove(toWindow: nil) 必须失效并清理 CADisplayLink")
    }

    // MARK: - 11. 紧凑点阵（灵动岛 36×21 @2x）保留瞳孔暗区、眼距分离与眉心居中对称

    func testCompactDotMatrixPreservesPupilHollowAndCenterSymmetry() throws {
        let pipeline = OpticalEyesMetalPipeline.shared
        XCTAssertTrue(pipeline.isReady, "Metal 管线应就绪")

        let widthPt: Float = 36
        let heightPt: Float = 21
        let dpr = 2
        let pxW = Int(widthPt) * dpr // 72
        let pxH = Int(heightPt) * dpr // 42

        let uniforms = OpticalEyesUniforms.make(
            widthPt: widthPt,
            heightPt: heightPt,
            specimen: .pi,
            emotion: .idle,
            engine: .dotMatrix,
            dpr: Float(dpr),
            timeSec: 0,
            blink: 0,
            pose: OpticalEyeEmotion.idle.lidPose,
            gazeX: 0,
            gazeY: 0
        )
        let cgImage = try XCTUnwrap(
            pipeline.renderOffscreenCGImage(uniforms: uniforms, pixelWidth: pxW, pixelHeight: pxH),
            "Pi 紧凑点阵离屏渲染失败"
        )
        let data = try XCTUnwrap(
            cgImage.dataProvider?.data,
            "无法读取离屏 CGImage 像素数据"
        )
        let bytes = try XCTUnwrap(
            CFDataGetBytePtr(data),
            "无法读取离屏 CGImage 像素指针"
        )
        let bpr = cgImage.bytesPerRow
        func avgAlpha(x0: Int, x1: Int, y0: Int, y1: Int) -> Double {
            var sum = 0.0
            var count = 0
            for y in max(0, y0)..<min(pxH, y1) {
                for x in max(0, x0)..<min(pxW, x1) {
                    let off = y * bpr + x * 4
                    sum += Double(bytes[off + 3]) / 255.0
                    count += 1
                }
            }
            return count > 0 ? sum / Double(count) : 0
        }

        // 1) 双眼中央鼻梁带（x=32..40, y=14..38）应保持纯黑分离，不粘连
        let bridgeAlpha = avgAlpha(x0: 32, x1: 40, y0: 14, y1: 38)
        XCTAssertLessThan(bridgeAlpha, 0.04, "紧凑点阵双眼之间应保留清晰暗隙，实测 bridgeAlpha=\(bridgeAlpha)")

        // 2) 左眼虹膜外圈应明显亮于左眼瞳孔中心暗区（拒绝退化成均匀实心方块）
        let leftCenterX = Int(round((Double(widthPt) * 0.5 - 0.36 * min(Double(widthPt) * 0.56, Double(heightPt) * 0.98)) * Double(dpr)))
        let eyeCenterY = Int(round((Double(heightPt) * 0.52 + 0.07 * min(Double(widthPt) * 0.56, Double(heightPt) * 0.98)) * Double(dpr)))
        let pupilAlpha = avgAlpha(x0: leftCenterX - 3, x1: leftCenterX + 3, y0: eyeCenterY - 3, y1: eyeCenterY + 3)
        let topIrisAlpha = avgAlpha(x0: leftCenterX - 6, x1: leftCenterX + 6, y0: eyeCenterY - 10, y1: eyeCenterY - 5)
        let botIrisAlpha = avgAlpha(x0: leftCenterX - 6, x1: leftCenterX + 6, y0: eyeCenterY + 5, y1: eyeCenterY + 10)
        let ringAlpha = (topIrisAlpha + botIrisAlpha) * 0.5
        XCTAssertGreaterThan(ringAlpha, 0.25, "左眼虹膜环应明亮清晰，实测 ringAlpha=\(ringAlpha)")
        XCTAssertLessThan(
            pupilAlpha,
            ringAlpha * 0.72,
            "紧凑点阵瞳孔中心必须明显暗于虹膜环以保留空洞感（pupilAlpha=\(pupilAlpha), ringAlpha=\(ringAlpha)）"
        )

        // 3) 眉心 2×2 金方块居中对称（覆盖中心 2 列且左右镜像严格对称）
        let foreheadCenterAlpha = avgAlpha(x0: 33, x1: 39, y0: 4, y1: 12)
        let foreheadLeftAlpha = avgAlpha(x0: 27, x1: 33, y0: 4, y1: 12)
        let foreheadRightAlpha = avgAlpha(x0: 39, x1: 45, y0: 4, y1: 12)
        XCTAssertGreaterThan(foreheadCenterAlpha, 0.22, "Pi 眉心 2×2 金方块应清晰点亮，实测=\(foreheadCenterAlpha)")
        XCTAssertLessThan(abs(foreheadLeftAlpha - foreheadRightAlpha), 0.05, "眉心金点应左右严格对称")

        // 4) Claude Code 疏朗 6 芒星眉心在 36×21 紧凑点阵下依然居中清晰点亮且左右对称
        let claudeUniforms = OpticalEyesUniforms.make(
            widthPt: widthPt,
            heightPt: heightPt,
            specimen: .claudeCode,
            emotion: .idle,
            engine: .dotMatrix,
            dpr: Float(dpr),
            timeSec: 0,
            blink: 0,
            pose: OpticalEyeEmotion.idle.lidPose,
            gazeX: 0,
            gazeY: 0
        )
        let claudeImg = try XCTUnwrap(
            pipeline.renderOffscreenCGImage(uniforms: claudeUniforms, pixelWidth: pxW, pixelHeight: pxH),
            "Claude Code 36×21 紧凑点阵离屏渲染失败"
        )
        let claudeData = try XCTUnwrap(
            claudeImg.dataProvider?.data,
            "无法读取 Claude Code 离屏 CGImage 像素数据"
        )
        let claudeBytes = try XCTUnwrap(
            CFDataGetBytePtr(claudeData),
            "无法读取 Claude Code 离屏 CGImage 像素指针"
        )
        let claudeBpr = claudeImg.bytesPerRow
        func claudeAvgAlpha(x0: Int, x1: Int, y0: Int, y1: Int) -> Double {
            var sum = 0.0
            var count = 0
            for y in max(0, y0)..<min(pxH, y1) {
                for x in max(0, x0)..<min(pxW, x1) {
                    sum += Double(claudeBytes[y * claudeBpr + x * 4 + 3]) / 255.0
                    count += 1
                }
            }
            return count > 0 ? sum / Double(count) : 0
        }
        let claudeStarCenter = claudeAvgAlpha(x0: 31, x1: 41, y0: 4, y1: 15)
        let claudeStarLeft = claudeAvgAlpha(x0: 27, x1: 35, y0: 4, y1: 15)
        let claudeStarRight = claudeAvgAlpha(x0: 37, x1: 45, y0: 4, y1: 15)
        XCTAssertGreaterThan(claudeStarCenter, 0.10, "Claude Code 眉心 6 芒星在 36×21 紧凑点阵应清晰点亮，实测=\(claudeStarCenter)")
        XCTAssertLessThan(abs(claudeStarLeft - claudeStarRight), 0.06, "Claude Code 眉心 6 芒星应左右对称")

        // 可选导出对照图（仅当显式传入环境变量时落盘，默认单测零磁盘副作用）
        if let dumpPath = ProcessInfo.processInfo.environment["VIGIL_DUMP_OPTICAL_PREVIEW_PATH"],
           !dumpPath.isEmpty {
            let specs: [OpticalEyeSpecimen] = [.pi, .antigravity, .claudeCode, .codex, .copilot, .workbuddy, .deepseek, .vigilPrime, .vigilLynx]
            let rowH = 110
            let sheetW = 520
            let sheetH = rowH * specs.count
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            if let ctx = CGContext(
                data: nil,
                width: sheetW,
                height: sheetH,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) {
                ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
                ctx.fill(CGRect(x: 0, y: 0, width: sheetW, height: sheetH))
                ctx.interpolationQuality = .none
                for (idx, spec) in specs.enumerated() {
                    let yBase = sheetH - (idx + 1) * rowH + 8
                    let bigU = OpticalEyesUniforms.make(
                        widthPt: 168, heightPt: 96, specimen: spec, emotion: .idle,
                        engine: .dotMatrix, dpr: 2, timeSec: 0, blink: 0,
                        pose: OpticalEyeEmotion.idle.lidPose, gazeX: 0, gazeY: 0
                    )
                    if let bigImg = pipeline.renderOffscreenCGImage(uniforms: bigU, pixelWidth: 168, pixelHeight: 96) {
                        ctx.draw(bigImg, in: CGRect(x: 10, y: yBase, width: 168, height: 96))
                    }
                    let smallU = OpticalEyesUniforms.make(
                        widthPt: 36, heightPt: 21, specimen: spec, emotion: .idle,
                        engine: .dotMatrix, dpr: 2, timeSec: 0, blink: 0,
                        pose: OpticalEyeEmotion.idle.lidPose, gazeX: 0, gazeY: 0
                    )
                    if let smallImg = pipeline.renderOffscreenCGImage(uniforms: smallU, pixelWidth: 72, pixelHeight: 42) {
                        // 1:1 真实 2x 像素大小 + 2x 放大检视（近邻采样看清每一颗真实 LED 点）
                        ctx.draw(smallImg, in: CGRect(x: 200, y: yBase + 27, width: 72, height: 42))
                        ctx.draw(smallImg, in: CGRect(x: 295, y: yBase + 6, width: 144, height: 84))
                    }
                }
                if let outImg = ctx.makeImage() {
                    let rep = NSBitmapImageRep(cgImage: outImg)
                    if let png = rep.representation(using: .png, properties: [:]) {
                        try? png.write(to: URL(fileURLWithPath: dumpPath))
                    }
                }
            }
        }
    }

    // MARK: - 12. 紧凑刘海眼眸帧率封顶与非 working 态 0 Hz 去重

    @MainActor
    func testCompactPillCapsTransientCadenceAndDeduplicatesStaticEmotions() throws {
        // 1) shader timeSec 仅在 .working 生效；.alert/.waiting 必须归零以实现 GPU 帧去重
        XCTAssertEqual(
            OpticalEyesMetalNSView.effectiveShaderTime(
                timeSec: 12.345,
                emotion: .alert,
                engine: .scanline,
                quantizeDotMatrixTime: false
            ),
            0
        )
        XCTAssertEqual(
            OpticalEyesMetalNSView.effectiveShaderTime(
                timeSec: 12.345,
                emotion: .waiting,
                engine: .dotMatrix,
                quantizeDotMatrixTime: true
            ),
            0
        )

        // 2) dotMatrix .working 稳态按 0.11s 量化，匹配片元着色器 stepTick
        let q1 = OpticalEyesMetalNSView.effectiveShaderTime(
            timeSec: 1.12,
            emotion: .working,
            engine: .dotMatrix,
            quantizeDotMatrixTime: true
        )
        let q2 = OpticalEyesMetalNSView.effectiveShaderTime(
            timeSec: 1.19,
            emotion: .working,
            engine: .dotMatrix,
            quantizeDotMatrixTime: true
        )
        XCTAssertEqual(q1, q2, accuracy: 0.0001)

        // 3) 紧凑 36×21 刘海眼眸在 .working 瞬态也不得拉升到 120 Hz，且 .alert / .waiting 稳态停表 0 Hz
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 120, height: 80),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        let pillEye = OpticalEyesMetalNSView(frame: NSRect(x: 0, y: 0, width: 36, height: 21))
        window.contentView?.addSubview(pillEye)
        defer { pillEye.removeFromSuperview() }

        let workingConfig = OpticalEyesRenderConfig(
            specimen: .claudeCode,
            emotion: .working,
            engine: .scanline,
            width: 36,
            height: 21,
            displayScale: 2.0,
            isVisible: true,
            drawerVisible: true,
            reduceMotion: false,
            gazeEnabled: false,
            pointerActive: false,
            blinkPhaseOffset: 10.0
        )
        pillEye.apply(config: workingConfig, gazeTracker: nil)
        let workingInterval = try XCTUnwrap(pillEye.effectiveCadenceInterval(for: workingConfig))
        XCTAssertGreaterThanOrEqual(workingInterval, 1.0 / 30.0 - 0.0001, "紧凑刘海眼眸不得触发 120 Hz 帧率")

        for staticEmotion in [OpticalEyeEmotion.alert, .waiting] {
            let staticView = OpticalEyesMetalNSView(frame: NSRect(x: 0, y: 0, width: 36, height: 21))
            window.contentView?.addSubview(staticView)
            let cfg = OpticalEyesRenderConfig(
                specimen: .claudeCode,
                emotion: staticEmotion,
                engine: .scanline,
                width: 36,
                height: 21,
                displayScale: 2.0,
                isVisible: true,
                drawerVisible: true,
                reduceMotion: false,
                gazeEnabled: false,
                pointerActive: false,
                blinkPhaseOffset: 10.0
            )
            staticView.apply(config: cfg, gazeTracker: nil)
            XCTAssertFalse(
                staticView.isDisplayLinkActive,
                "\(staticEmotion.code) 稳态无 shader time 动画，必须停表 0 Hz"
            )
            staticView.removeFromSuperview()
        }
    }
}
