import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class AgentMascotRoutingTests: XCTestCase {

    // MARK: - 双轨尺寸阈值判定

    func testShouldUseMascotThreshold() {
        XCTAssertEqual(AgentLogoView.mascotSizeThreshold, 20)
        XCTAssertFalse(AgentLogoView.shouldUseMascot(forSize: 10))
        XCTAssertFalse(AgentLogoView.shouldUseMascot(forSize: 15))
        XCTAssertFalse(AgentLogoView.shouldUseMascot(forSize: 19))
        XCTAssertFalse(AgentLogoView.shouldUseMascot(forSize: 19.9))

        XCTAssertTrue(AgentLogoView.shouldUseMascot(forSize: 20))
        XCTAssertTrue(AgentLogoView.shouldUseMascot(forSize: 26))
        XCTAssertTrue(AgentLogoView.shouldUseMascot(forSize: 28))
        XCTAssertTrue(AgentLogoView.shouldUseMascot(forSize: 40))
    }

    // MARK: - 7 大品牌光学眼眸映射与紧凑图标资源校验

    func testRemainingBrandsAndOpticalEyeSpecimensMapCleanly() throws {
        let expectedSpecimens: [(AgentBrand, OpticalEyeSpecimen)] = [
            (.gemini, .antigravity),
            (.claude, .claudeCode),
            (.codex, .codex),
            (.copilot, .copilot),
            (.dsh, .deepseek),
            (.pi, .pi),
            (.workbuddy, .workbuddy),
        ]

        for (brand, specimen) in expectedSpecimens {
            XCTAssertEqual(
                OpticalEyeSpecimen.resolve(brand: brand, isRecognized: true, fallback: .prime),
                specimen,
                "品牌 \(brand) 应映射到光学眼眸 \(specimen)"
            )
            XCTAssertEqual(
                OpticalEyeSpecimen.resolve(brand: brand, isRecognized: true, fallback: .lynx),
                specimen,
                "已识别品牌 \(brand) 不受兜底原型影响"
            )
        }

        // < 20pt 官方厂商紧凑图标须完好保留在 Resources 中
        let resourcesURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Resources")
        let compactIcons = [
            "claude_logo.png",
            "codex_logo.png",
            "copilot_logo.png",
            "dsh_logo.png",
            "gemini_aurora.png",
            "workbuddy_logo.png",
        ]
        for iconName in compactIcons {
            let iconURL = resourcesURL.appendingPathComponent(iconName)
            let image = try XCTUnwrap(
                NSImage(contentsOf: iconURL),
                "缺少紧凑厂商图标资源: \(iconName)"
            )
            XCTAssertTrue(image.isValid, "\(iconName) 图像无效")
        }
    }

    // MARK: - DeepSeek Harness (dsh) 品牌识别与光学眼眸映射

    func testDshBrandAndOpticalEyeRouting() {
        XCTAssertEqual(AgentBrand(agentType: "dsh"), .dsh)
        XCTAssertEqual(AgentBrand(agentType: "deepseek"), .dsh)
        XCTAssertEqual(AgentBrand(agentType: "deepseek-harness"), .dsh)
        XCTAssertEqual(AgentBrand(agentType: "deepseek_harness"), .dsh)
        XCTAssertEqual(AgentBrand.displayName(for: "dsh"), "DeepSeek Harness")
        XCTAssertEqual(AgentBrand.displayName(for: "deepseek-harness"), "DeepSeek Harness")

        XCTAssertEqual(OpticalEyeSpecimen.resolve(agentType: "dsh"), .deepseek)
        XCTAssertEqual(OpticalEyeSpecimen.resolve(agentType: "deepseek-harness"), .deepseek)
    }

    // MARK: - GitHub Copilot 品牌识别、光学眼眸映射与紧凑图标校验

    func testCopilotBrandOpticalEyeAndCompactIcon() throws {
        XCTAssertEqual(AgentBrand(agentType: "copilot"), .copilot)
        XCTAssertEqual(AgentBrand(agentType: "github-copilot"), .copilot)
        XCTAssertEqual(AgentBrand(agentType: "github_copilot"), .copilot)
        XCTAssertEqual(AgentBrand(agentType: "gh-copilot"), .copilot)
        XCTAssertEqual(AgentBrand(agentType: "GitHub-Copilot"), .copilot)
        XCTAssertEqual(AgentBrand.displayName(for: "copilot"), "Copilot")
        XCTAssertEqual(AgentBrand.displayName(for: "github-copilot"), "Copilot")
        XCTAssertEqual(AgentBrand.displayName(for: "gh-copilot"), "Copilot")

        XCTAssertEqual(OpticalEyeSpecimen.resolve(agentType: "copilot"), .copilot)
        XCTAssertEqual(OpticalEyeSpecimen.resolve(agentType: "github-copilot"), .copilot)

        let copilotLogoURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Resources/copilot_logo.png")
        let copilotLogo = try XCTUnwrap(
            NSImage(contentsOf: copilotLogoURL),
            "缺少 copilot 官方白色 Logo 资源: copilot_logo.png"
        )
        XCTAssertTrue(copilotLogo.isValid, "copilot_logo.png 图像无效")
        let hasLogoRep = copilotLogo.representations.contains { rep in
            rep.pixelsWide >= 128 && rep.pixelsHigh >= 128
        }
        XCTAssertTrue(hasLogoRep, "copilot_logo.png 应为 128×128 级别高清图像")
    }

    // MARK: - 3D 手办与 2D 小标丝滑刚体微悬浮动效

    func testMascotPoseRemainsRigidWithEnergyPulseWhileSmallVectorKeepsBounce() {
        let brands: [(AgentBrand, Double)] = [
            (.gemini, 4.5),
            (.codex, 6.5),
            (.claude, 5.2),
            (.pi, 5.2),
            (.workbuddy, 5.2),
            (.dsh, 5.0),
            (.copilot, 4.8),
        ]
        for size in [CGFloat(28), CGFloat(64)] {
            for (brand, maxRot) in brands {
                var peakLift: CGFloat = 0
                for step in 0..<24 {
                    let phase = CGFloat(step) / 24.0
                    let pose = AgentLogoView.pose(forPhase: phase, brand: brand, size: size)
                    XCTAssertEqual(pose.scaleX, 1.0, accuracy: 0.0001, "3D 手办不得出现横向形变")
                    XCTAssertEqual(pose.scaleY, 1.0, accuracy: 0.0001, "3D 手办不得出现纵向压扁/拉伸")
                    XCTAssertGreaterThanOrEqual(pose.lift, -0.0001)
                    XCTAssertLessThanOrEqual(pose.lift, 8.1)
                    XCTAssertLessThanOrEqual(abs(pose.rotation), maxRot + 0.0001)
                    XCTAssertGreaterThanOrEqual(pose.energyPulse, 0.45 - 0.0001)
                    XCTAssertLessThanOrEqual(pose.energyPulse, 1.0 + 0.0001)
                    peakLift = max(peakLift, pose.lift)
                }
                // 保持充足行程（>= 3.5pt），杜绝 28pt 小尺寸下因 1–2px 位移导致的步进卡顿感
                XCTAssertGreaterThanOrEqual(peakLift, 3.5)
            }

            let idlePose = AgentLogoView.pose(at: Date(), processing: false, brand: .gemini, size: size)
            XCTAssertEqual(idlePose, LogoPose())
        }

        // size < 20 的 2D 矢量标同样保持刚体丝滑微浮（>= 3.0pt 行程，零卡通挤压拉伸）
        var smallPeakLift: CGFloat = 0
        for step in 0..<24 {
            let phase = CGFloat(step) / 24.0
            let smallPose = AgentLogoView.pose(forPhase: phase, brand: .pi, size: 15)
            XCTAssertEqual(smallPose.scaleX, 1.0, accuracy: 0.0001)
            XCTAssertEqual(smallPose.scaleY, 1.0, accuracy: 0.0001)
            XCTAssertEqual(smallPose.rotation, 0, accuracy: 0.0001)
            XCTAssertEqual(smallPose.energyPulse, 0)
            smallPeakLift = max(smallPeakLift, smallPose.lift)
        }
        XCTAssertGreaterThanOrEqual(smallPeakLift, 3.0)
    }

    // MARK: - 光学眼眸呈现样式与兜底路由

    func testPresentationStyleDefaultsAndShowcaseOverride() {
        let defaultLogo = AgentLogoView(agentType: "claude", isProcessing: false)
        XCTAssertEqual(defaultLogo.presentationStyle, .auto)
        let showcaseLogo = AgentLogoView(
            agentType: "gemini",
            isProcessing: false,
            size: 32,
            isVisible: true,
            presentationStyle: .showcase3D
        )
        XCTAssertEqual(showcaseLogo.presentationStyle, .showcase3D)
    }

    @MainActor
    func testOpticalEyeFallbackRouting() {
        let expectedSpecimens: [(AgentBrand, OpticalEyeSpecimen)] = [
            (.gemini, .antigravity),
            (.claude, .claudeCode),
            (.codex, .codex),
            (.pi, .pi),
            (.workbuddy, .workbuddy),
            (.dsh, .deepseek),
            (.copilot, .copilot),
        ]

        for (brand, expectedSpecimen) in expectedSpecimens {
            XCTAssertEqual(
                OpticalEyeSpecimen.resolve(brand: brand, isRecognized: true, fallback: .prime),
                expectedSpecimen
            )
        }

        XCTAssertEqual(
            OpticalEyeSpecimen.resolve(agentType: "unknown-otlp-host", fallback: .prime),
            .vigilPrime
        )
        XCTAssertEqual(
            OpticalEyeSpecimen.resolve(agentType: "unknown-otlp-host", fallback: .lynx),
            .vigilLynx
        )
    }

    @MainActor
    func testAllOpticalEyeSpecimensRenderCleanlyAcrossWorkAndIdleStates() throws {
        XCTAssertEqual(OpticalEyeSpecimen.allCases.count, 9)

        for specimen in OpticalEyeSpecimen.allCases {
            for emotion in [OpticalEyeEmotion.idle, .working] {
                let view = OpticalEyesView(
                    specimen: specimen,
                    emotion: emotion,
                    engine: .scanline,
                    width: 48,
                    height: 30,
                    isVisible: false
                )
                .background(Color.black)
                .environment(\.colorScheme, .dark)

                let renderer = ImageRenderer(content: view)
                renderer.scale = 2.0
                let cgImage = try XCTUnwrap(
                    renderer.cgImage,
                    "光学眼眸离屏渲染失败: \(specimen.slug) / \(emotion.code)"
                )
                XCTAssertEqual(cgImage.width, 48 * 2)
                XCTAssertEqual(cgImage.height, 30 * 2)
            }
        }
    }

    // MARK: - 工具与运行一体式工作台策略（Master-Detail Workbench）

    func testAgentFleetWorkbenchPolicySelectionAndScalabilityThresholds() {
        XCTAssertTrue(AgentLogoView.isRecognizedBrand(agentType: "claude-code"))
        XCTAssertTrue(AgentLogoView.isRecognizedBrand(agentType: "codex"))
        XCTAssertTrue(AgentLogoView.isRecognizedBrand(agentType: "antigravity"))
        XCTAssertTrue(AgentLogoView.isRecognizedBrand(agentType: "pi"))
        XCTAssertTrue(AgentLogoView.isRecognizedBrand(agentType: "pi-coding-agent"))
        XCTAssertTrue(AgentLogoView.isRecognizedBrand(agentType: "workbuddy"))
        XCTAssertTrue(AgentLogoView.isRecognizedBrand(agentType: "dsh"))
        XCTAssertTrue(AgentLogoView.isRecognizedBrand(agentType: "copilot"))
        XCTAssertFalse(AgentLogoView.isRecognizedBrand(agentType: "otel-agent-1"))
        XCTAssertFalse(AgentLogoView.isRecognizedBrand(agentType: "opencode"))
        XCTAssertFalse(AgentLogoView.isRecognizedBrand(agentType: "custom-agent"))

        XCTAssertEqual(AgentFleetWorkbenchPolicy.rosterRowHeight, 44)
        XCTAssertEqual(AgentFleetWorkbenchPolicy.maxUnscrolledRowCount, 8)
        XCTAssertEqual(AgentFleetWorkbenchPolicy.searchBarThreshold, 8)
        XCTAssertEqual(AgentFleetWorkbenchPolicy.rosterMaxScrollHeight, 352)

        XCTAssertFalse(AgentFleetWorkbenchPolicy.shouldShowSearchBar(totalSourceCount: 7))
        XCTAssertTrue(AgentFleetWorkbenchPolicy.shouldShowSearchBar(totalSourceCount: 8))
        XCTAssertTrue(AgentFleetWorkbenchPolicy.shouldShowSearchBar(totalSourceCount: 60))

        XCTAssertFalse(AgentFleetWorkbenchPolicy.shouldUseScrollableRoster(visibleRowCount: 7))
        XCTAssertFalse(AgentFleetWorkbenchPolicy.shouldUseScrollableRoster(visibleRowCount: 8))
        XCTAssertTrue(AgentFleetWorkbenchPolicy.shouldUseScrollableRoster(visibleRowCount: 9))

        let claude = AgentSourceStatus(
            id: "claude-code",
            monitoringEnabled: true,
            detectedOnDisk: true,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: true
        )
        let agy = AgentSourceStatus(
            id: "antigravity",
            monitoringEnabled: true,
            detectedOnDisk: true,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: true
        )
        let pi = AgentSourceStatus(
            id: "pi",
            monitoringEnabled: true,
            detectedOnDisk: true,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: true
        )
        let piRunning = AgentSourceStatus(
            id: "pi",
            monitoringEnabled: true,
            detectedOnDisk: true,
            activeSessionCount: 1,
            hookSupported: true,
            hookInstalled: true
        )
        let copilotUndetected = AgentSourceStatus(
            id: "copilot",
            monitoringEnabled: false,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false
        )
        let dshUndetected = AgentSourceStatus(
            id: "dsh",
            monitoringEnabled: false,
            detectedOnDisk: false,
            activeSessionCount: 0,
            hookSupported: true,
            hookInstalled: false
        )

        // 1) 无显式选中且无运行中会话时，默认优先选中近期用量最高的工具
        XCTAssertEqual(
            AgentFleetWorkbenchPolicy.resolveSelectedSourceId(
                in: [claude, agy, pi],
                focusedSourceId: nil,
                currentSelectionId: nil,
                tokenCountBySourceId: ["antigravity": 7_000_000, "pi": 132_000_000]
            ),
            "pi"
        )

        // 2) 有运行中会话时优先选中运行中的工具
        XCTAssertEqual(
            AgentFleetWorkbenchPolicy.resolveSelectedSourceId(
                in: [claude, agy, piRunning],
                focusedSourceId: nil,
                currentSelectionId: nil,
                tokenCountBySourceId: ["antigravity": 999_000_000]
            ),
            "pi"
        )

        // 3) 用户已手动选中时保持选中，不被用量变化打断
        XCTAssertEqual(
            AgentFleetWorkbenchPolicy.resolveSelectedSourceId(
                in: [claude, agy, piRunning],
                focusedSourceId: nil,
                currentSelectionId: "claude-code",
                tokenCountBySourceId: ["pi": 132_000_000]
            ),
            "claude-code"
        )

        // 4) 外部深链聚焦优先级最高
        XCTAssertEqual(
            AgentFleetWorkbenchPolicy.resolveSelectedSourceId(
                in: [claude, agy, piRunning],
                focusedSourceId: "antigravity",
                currentSelectionId: "claude-code",
                tokenCountBySourceId: ["pi": 132_000_000]
            ),
            "antigravity"
        )

        // 5) 未安装分组：>=2 款未安装时折叠收纳；搜索时全部展开；聚焦未安装工具时提至主列表
        let splitDefault = AgentFleetWorkbenchPolicy.splitUndetectedSources(
            [claude, copilotUndetected, dshUndetected],
            focusedSourceId: nil,
            isSearching: false
        )
        XCTAssertTrue(splitDefault.shouldSplit)
        XCTAssertEqual(splitDefault.primary.map(\.id), ["claude-code"])
        XCTAssertEqual(splitDefault.undetected.map(\.id), ["copilot", "dsh"])

        let splitSearching = AgentFleetWorkbenchPolicy.splitUndetectedSources(
            [claude, copilotUndetected, dshUndetected],
            focusedSourceId: nil,
            isSearching: true
        )
        XCTAssertFalse(splitSearching.shouldSplit)
        XCTAssertEqual(splitSearching.primary.count, 3)

        let splitFocused = AgentFleetWorkbenchPolicy.splitUndetectedSources(
            [claude, copilotUndetected, dshUndetected],
            focusedSourceId: "copilot",
            isSearching: false
        )
        XCTAssertFalse(splitFocused.shouldSplit)
        XCTAssertEqual(splitFocused.primary.count, 3)
    }

    @MainActor
    func testToolsAndRuntimeWorkbenchRendersOffscreenAtStandardAndMultiAgentScale() throws {
        let suiteName = "AgentFleetWorkbenchRenderTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let now = Date().timeIntervalSince1970 * 1000
        let store = PulseStore(userDefaults: defaults)
        let baseSources: [AgentSourceStatus] = [
            AgentSourceStatus(
                id: "claude-code",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true,
                usage: AgentSourceUsage(
                    trackedSessions: 1,
                    totalTurns: 0,
                    totalActions: 0,
                    totalTokens: 0,
                    outputTokens: 0,
                    lastActivityAt: now - 17 * 60 * 1000,
                    latestModel: nil
                )
            ),
            AgentSourceStatus(
                id: "codex",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true
            ),
            AgentSourceStatus(
                id: "workbuddy",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true
            ),
            AgentSourceStatus(
                id: "antigravity",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true,
                usage: AgentSourceUsage(
                    trackedSessions: 2,
                    totalTurns: 3,
                    totalActions: 16,
                    totalTokens: 7_000_000,
                    outputTokens: 120_000,
                    lastActivityAt: now - 50 * 60 * 1000,
                    latestModel: "gemini-4-neon-xhigh"
                )
            ),
            AgentSourceStatus(
                id: "pi",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true,
                usage: AgentSourceUsage(
                    trackedSessions: 8,
                    totalTurns: 170,
                    totalActions: 2327,
                    totalTokens: 132_000_000,
                    outputTokens: 4_200_000,
                    lastActivityAt: now - 38 * 60 * 1000,
                    latestModel: "catpaw-cli/glm-5.4"
                )
            ),
            AgentSourceStatus(
                id: "dsh",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true
            ),
            AgentSourceStatus(
                id: "copilot",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true
            ),
        ]
        store.applyAgentSourcesUpdate(baseSources)

        let view7 = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            navigation: SettingsNavigationModel(initialTab: .toolsAndRuntime)
        )
        .frame(width: 1020, height: 820)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let renderer7 = ImageRenderer(content: view7)
        renderer7.scale = 2.0
        let image7 = try XCTUnwrap(renderer7.cgImage)
        XCTAssertEqual(image7.width, 1020 * 2)
        XCTAssertEqual(image7.height, 820 * 2)

        if let previewPath = ProcessInfo.processInfo.environment["VIGIL_SAVE_WORKBENCH_PREVIEW"], !previewPath.isEmpty {
            let rep = NSBitmapImageRep(cgImage: image7)
            if let png = rep.representation(using: .png, properties: [:]) {
                try png.write(to: URL(fileURLWithPath: previewPath))
            }
        }

        // 模拟未来通过 OTLP / 通用 Hook 接入 12 个工具时，依然可在最小窗宽 840pt 稳定离屏渲染
        var extendedSources = baseSources
        for idx in 1...5 {
            extendedSources.append(
                AgentSourceStatus(
                    id: "otel-agent-\(idx)",
                    monitoringEnabled: idx % 2 == 0,
                    detectedOnDisk: true,
                    activeSessionCount: idx == 1 ? 1 : 0,
                    hookSupported: false,
                    hookInstalled: false
                )
            )
        }
        store.applyAgentSourcesUpdate(extendedSources)

        let view12 = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            navigation: SettingsNavigationModel(initialTab: .toolsAndRuntime)
        )
        .frame(width: 840, height: 760)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let renderer12 = ImageRenderer(content: view12)
        renderer12.scale = 2.0
        let image12 = try XCTUnwrap(renderer12.cgImage)
        XCTAssertEqual(image12.width, 840 * 2)
        XCTAssertEqual(image12.height, 760 * 2)

        if let preview12Path = ProcessInfo.processInfo.environment["VIGIL_SAVE_WORKBENCH_PREVIEW_12"], !preview12Path.isEmpty {
            let rep12 = NSBitmapImageRep(cgImage: image12)
            if let png12 = rep12.representation(using: .png, properties: [:]) {
                try png12.write(to: URL(fileURLWithPath: preview12Path))
            }
        }
    }

    // MARK: - 未知 / 长尾 OTLP 宿主全尺寸兜底光学眼眸

    @MainActor
    func testUnrecognizedOtlpAgentsFallbackToOpticalEyesAcrossSizesColorsAndGrouping() throws {
        let otlpAgents = [
            ("opencode", "OpenCode"),
            ("qwen-code", "Qwen Code"),
            ("goose", "Block Goose"),
            ("kilo-code", "Kilo Code"),
            ("factory-droid", "Factory Droid"),
            ("kimi-cli", "Kimi CLI"),
            ("otel-agent", "OTel Agent"),
        ]

        let piAccent = AgentBrand.accentColor(for: "pi")
        for (slug, expectedName) in otlpAgents {
            XCTAssertFalse(AgentLogoView.isRecognizedBrand(agentType: slug), "\(slug) 应走通用光学眼眸兜底")
            XCTAssertEqual(OpticalEyeSpecimen.resolve(agentType: slug, fallback: .prime), .vigilPrime)
            XCTAssertEqual(OpticalEyeSpecimen.resolve(agentType: slug, fallback: .lynx), .vigilLynx)
            XCTAssertEqual(AgentBrand.displayName(for: slug), expectedName)
            XCTAssertNotEqual(AgentBrand.accentColor(for: slug), piAccent, "\(slug) 不得复用 Pi 珊瑚红")
            XCTAssertEqual(
                DataSourcesSessionGrouping.normalizedBrandKey(for: slug),
                slug,
                "\(slug) 不得被统计并入 pi"
            )
        }

        // 三个尺寸档位（< 20pt 折叠态 / 36pt 标准光学眼眸 / 96pt 展示态光学眼眸）均须无崩溃离屏渲染
        for (size, style): (CGFloat, AgentMascotPresentationStyle) in [
            (15, .auto),
            (36, .auto),
            (96, .showcase3D),
        ] {
            let view = AgentLogoView(
                agentType: "opencode",
                isProcessing: false,
                size: size,
                isVisible: false,
                presentationStyle: style
            )
            .frame(width: max(32, size * 1.4), height: max(32, size * 1.4))
            .background(Color.black)
            .environment(\.colorScheme, .dark)

            let renderer = ImageRenderer(content: view)
            renderer.scale = 2.0
            XCTAssertNotNil(
                renderer.cgImage,
                "通用光学眼眸在 size=\(size) style=\(style) 下离屏渲染失败"
            )
        }
    }

    // MARK: - 灵动岛任务卡 8pt 网格与光学眼眸居中布局校验

    @MainActor
    func testWaveCardHeaderMascotOpticalEyesCenteredMetricsAndRender() throws {
        let cardPaddingX: CGFloat = 16
        let headerSpacing: CGFloat = 8
        let rightColumnAxis: CGFloat = 82

        let multiLine = WaveCard.headerMascotMetrics(hasSecondaryHeaderContent: true)
        let singleLine = WaveCard.headerMascotMetrics(hasSecondaryHeaderContent: false)

        // 1. 双目宽画幅饱满居中对齐：布局宽 58pt，视觉尺寸 60pt，零不对称透明留白偏移
        XCTAssertEqual(multiLine.layoutWidth, 58)
        XCTAssertEqual(multiLine.layoutHeight, 42)
        XCTAssertEqual(multiLine.visualSize, 60)
        XCTAssertEqual(multiLine.opticalOffsetX, 0)
        XCTAssertEqual(multiLine.opticalOffsetY, 0)
        XCTAssertEqual(cardPaddingX + multiLine.layoutWidth + headerSpacing, rightColumnAxis)

        XCTAssertEqual(singleLine.layoutWidth, 58)
        XCTAssertEqual(singleLine.layoutHeight, 38)
        XCTAssertEqual(singleLine.visualSize, 60)
        XCTAssertEqual(singleLine.opticalOffsetX, 0)
        XCTAssertEqual(singleLine.opticalOffsetY, 0)
        XCTAssertEqual(cardPaddingX + singleLine.layoutWidth + headerSpacing, rightColumnAxis)

        // 2. 光学眼眸在双行/单行头槽内离屏渲染不越界、不崩溃
        for metrics in [multiLine, singleLine] {
            let slotView = OpticalEyesView(
                specimen: .claudeCode,
                emotion: .working,
                engine: .scanline,
                width: metrics.visualSize,
                height: min(metrics.layoutHeight, 34),
                isVisible: false
            )
            .frame(width: metrics.layoutWidth, height: metrics.layoutHeight, alignment: .center)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

            let renderer = ImageRenderer(content: slotView)
            renderer.scale = 2.0
            let cgImage = try XCTUnwrap(renderer.cgImage, "任务卡头部光学眼眸离屏渲染失败")
            XCTAssertEqual(cgImage.width, Int(metrics.layoutWidth) * 2)
            XCTAssertEqual(cgImage.height, Int(metrics.layoutHeight) * 2)
        }
    }

    // MARK: - 空闲态随机三位光学眼眸舞台与旧回落屏蔽校验

    @MainActor
    func testIdleYushouStageCardTrioSelectionAnimationGatingAndRender() throws {
        // 1. 所有 7 位候选 Agent 均映射到唯一非兜底的光学眼眸标本
        XCTAssertEqual(IdleYushouStageCard.candidateAgentTypes.count, 7)
        var resolvedSpecimens: Set<OpticalEyeSpecimen> = []
        for agentType in IdleYushouStageCard.candidateAgentTypes {
            let specimen = OpticalEyeSpecimen.resolve(agentType: agentType, fallback: .prime)
            XCTAssertNotEqual(specimen, .vigilPrime, "候选 \(agentType) 不应落到 prime 兜底")
            XCTAssertNotEqual(specimen, .vigilLynx, "候选 \(agentType) 不应落到 lynx 兜底")
            resolvedSpecimens.insert(specimen)
        }
        XCTAssertEqual(resolvedSpecimens.count, 7)

        // 2. 随机抽选始终返回 3 个互不重复的合法玉守，且换班尽量避免完全相同三人组
        let firstTrio = IdleYushouStageCard.pickRandomTrio()
        XCTAssertEqual(firstTrio.count, 3)
        XCTAssertEqual(Set(firstTrio).count, 3)
        XCTAssertTrue(Set(firstTrio).isSubset(of: Set(IdleYushouStageCard.candidateAgentTypes)))

        let nextTrio = IdleYushouStageCard.pickRandomTrio(excluding: firstTrio)
        XCTAssertEqual(nextTrio.count, 3)
        XCTAssertEqual(Set(nextTrio).count, 3)
        XCTAssertNotEqual(Set(nextTrio), Set(firstTrio))

        // 3. 仅在展开可见且未开启减动效时挂载单一定时器，收起立即暂停零空转
        XCTAssertTrue(IdleYushouStageCard.shouldAnimate(isVisible: true, drawerVisible: true, reduceMotion: false))
        XCTAssertFalse(IdleYushouStageCard.shouldAnimate(isVisible: false, drawerVisible: true, reduceMotion: false))
        XCTAssertFalse(IdleYushouStageCard.shouldAnimate(isVisible: true, drawerVisible: false, reduceMotion: false))
        XCTAssertFalse(IdleYushouStageCard.shouldAnimate(isVisible: true, drawerVisible: true, reduceMotion: true))

        // 4. 现代 daemon 即使残留空会话也不回落旧版 SessionSummaryCard
        XCTAssertFalse(
            ExpandedDrawerView.shouldRenderLegacySessionFallback(
                selectedWorkspace: nil,
                selectedSession: nil,
                hasModernWorkspaceProtocol: true
            )
        )
        XCTAssertFalse(
            ExpandedDrawerView.shouldRenderLegacySessionFallback(
                selectedWorkspace: nil,
                selectedSession: nil,
                hasModernWorkspaceProtocol: false
            )
        )

        // 4.5 空闲空态且无顶栏内容时折叠空白 DrawerHeaderView，并将收起按钮内嵌进卡片右侧
        XCTAssertFalse(
            ExpandedDrawerView.shouldRenderDrawerHeader(
                hasWorkspaces: false,
                hasClearableCompletedWorkspaces: false,
                hasLegacyMultiSessionSwitcher: false,
                unreadDistillCandidateCount: 0,
                hasActiveInteractions: false,
                hasActiveOnboarding: false,
                isShowingEmptyState: true
            )
        )
        XCTAssertTrue(
            ExpandedDrawerView.shouldRenderDrawerHeader(
                hasWorkspaces: true,
                hasClearableCompletedWorkspaces: false,
                hasLegacyMultiSessionSwitcher: false,
                unreadDistillCandidateCount: 0,
                hasActiveInteractions: false,
                hasActiveOnboarding: false,
                isShowingEmptyState: false
            )
        )
        XCTAssertTrue(
            ExpandedDrawerView.shouldRenderDrawerHeader(
                hasWorkspaces: false,
                hasClearableCompletedWorkspaces: false,
                hasLegacyMultiSessionSwitcher: false,
                unreadDistillCandidateCount: 1,
                hasActiveInteractions: false,
                hasActiveOnboarding: false,
                isShowingEmptyState: true
            )
        )

        // 5. 离屏渲染完整 566pt 宽卡（含内嵌收起按钮）无崩溃
        let card = IdleYushouStageCard(
            title: "监听已就绪 · 静待 AI 开始工作",
            subtitle: "在任意项目运行 AI 编程工具后，进度与改动会实时出现在这里",
            isVisible: false,
            onCollapse: {}
        )
        .frame(width: 566)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "IdleYushouStageCard 离屏渲染失败")
        XCTAssertEqual(cgImage.width, 566 * 2)
        XCTAssertLessThanOrEqual(
            cgImage.height,
            96 * 2,
            "空闲玉守舞台卡应保持紧凑高度（<= 96pt），当前: \(cgImage.height / 2)pt"
        )

        // 6. 外接无刘海屏展开空态不得被 minExpandedHeight 硬撑出底部纯黑空洞（上下均为 12pt 视觉等距）
        let cardHeight = CGFloat(cgImage.height) / renderer.scale
        let externalTopPad = ExpandedDrawerView.contentTopPadding(showHeaderBar: false, hasNotch: false)
        XCTAssertEqual(externalTopPad, 0)
        let externalMeasuredContent = externalTopPad + cardHeight + 12
        let externalExpandedHeight = ExpandedDrawerView.resolvedDesiredExpandedHeight(
            topInset: 12,
            shouldRenderHeaderBar: false,
            measuredHeaderHeight: 28,
            measuredContentHeight: externalMeasuredContent,
            hasNotch: false
        )
        XCTAssertEqual(
            externalExpandedHeight,
            12 + externalMeasuredContent,
            accuracy: 0.5,
            "外接屏空闲展开高度必须严丝合缝贴合内容底边，不得再被过大的 minExpandedHeight 撑出底部黑边"
        )
        XCTAssertLessThanOrEqual(externalExpandedHeight, 112)

        let externalMetrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 2560, height: 1440),
            hasNotch: false,
            notchWidth: 180,
            notchHeight: 37,
            collapsedSize: CGSize(width: 252, height: 37),
            expandedSize: NotchGeometry.expandedSize
        )
        let externalPanelFrame = NotchGeometry.panelFrame(
            for: externalMetrics,
            expanded: true,
            expandedHeight: externalExpandedHeight
        )
        XCTAssertEqual(
            externalPanelFrame.height,
            externalExpandedHeight + NotchGeometry.shadowMargin,
            accuracy: 0.5
        )
    }
}
