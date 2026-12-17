import AppKit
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

    // MARK: - Claude 双形态路由

    func testClaudeMascotRouting() {
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .claude,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_claude-code"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .claude,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_claude-code_lamp"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .claude,
                isProcessing: true,
                claudeVariant: .classic,
                piVariant: .triColor
            ),
            "agent_mascot_claude-code"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .claude,
                isProcessing: false,
                claudeVariant: .classic,
                piVariant: .triColor
            ),
            "agent_mascot_claude-code"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .claude,
                isProcessing: false,
                claudeVariant: .lamp,
                piVariant: .triColor
            ),
            "agent_mascot_claude-code_lamp"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .claude,
                isProcessing: true,
                claudeVariant: .lamp,
                piVariant: .triColor
            ),
            "agent_mascot_claude-code_lamp"
        )
    }

    // MARK: - Pi 双配色路由

    func testPiMascotRouting() {
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .pi,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_pi"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .pi,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_pi"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .pi,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .monochrome
            ),
            "agent_mascot_pi_mono"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .pi,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .monochrome
            ),
            "agent_mascot_pi_mono"
        )
    }

    // MARK: - 其余品牌路由与 7 张资源加载

    func testRemainingBrandsAndAllBundledMascotAssetsLoadCleanly() throws {
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .gemini,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_antigravity"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .codex,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_codex"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .workbuddy,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_workbuddy"
        )

        let expectedAssets = [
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

        for assetName in expectedAssets {
            let image = try XCTUnwrap(
                AgentLogoView.bundledMascotImage(named: assetName),
                "缺少 3D 手办透明底 PNG 资源: \(assetName)"
            )
            XCTAssertTrue(image.isValid, "\(assetName) 图像无效")
            XCTAssertGreaterThanOrEqual(image.size.width, 128, "\(assetName) 宽度过小")
            XCTAssertGreaterThanOrEqual(image.size.height, 128, "\(assetName) 高度过小")

            let hasHighResRep = image.representations.contains { rep in
                rep.pixelsWide >= 256 && rep.pixelsHigh >= 256
            }
            XCTAssertTrue(hasHighResRep, "\(assetName) 应为 256×256 级别高清图像")
        }
    }

    // MARK: - 枚举循环切换完整性

    func testMascotVariantCycleCompleteness() {
        XCTAssertEqual(ClaudeMascotVariant.auto.next, .classic)
        XCTAssertEqual(ClaudeMascotVariant.classic.next, .lamp)
        XCTAssertEqual(ClaudeMascotVariant.lamp.next, .auto)

        var visitedClaude: Set<ClaudeMascotVariant> = []
        var currentClaude = ClaudeMascotVariant.auto
        for _ in 0..<ClaudeMascotVariant.allCases.count {
            visitedClaude.insert(currentClaude)
            currentClaude = currentClaude.next
        }
        XCTAssertEqual(visitedClaude, Set(ClaudeMascotVariant.allCases))
        XCTAssertEqual(currentClaude, .auto)

        XCTAssertEqual(PiMascotVariant.triColor.next, .monochrome)
        XCTAssertEqual(PiMascotVariant.monochrome.next, .triColor)

        var visitedPi: Set<PiMascotVariant> = []
        var currentPi = PiMascotVariant.triColor
        for _ in 0..<PiMascotVariant.allCases.count {
            visitedPi.insert(currentPi)
            currentPi = currentPi.next
        }
        XCTAssertEqual(visitedPi, Set(PiMascotVariant.allCases))
        XCTAssertEqual(currentPi, .triColor)
    }

    // MARK: - DeepSeek Harness (dsh) 双皮肤路由与资源校验

    func testDshMascotRoutingAndVariantCycle() throws {
        XCTAssertEqual(AgentBrand(agentType: "dsh"), .dsh)
        XCTAssertEqual(AgentBrand(agentType: "deepseek"), .dsh)
        XCTAssertEqual(AgentBrand(agentType: "deepseek-harness"), .dsh)
        XCTAssertEqual(AgentBrand(agentType: "deepseek_harness"), .dsh)
        XCTAssertEqual(AgentBrand.displayName(for: "dsh"), "DeepSeek Harness")
        XCTAssertEqual(AgentBrand.displayName(for: "deepseek-harness"), "DeepSeek Harness")

        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .dsh,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_dsh"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .dsh,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor,
                dshVariant: .whale
            ),
            "agent_mascot_dsh"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .dsh,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .triColor,
                dshVariant: .whaleGirl
            ),
            "agent_mascot_dsh_girl"
        )

        XCTAssertEqual(DshMascotVariant.whale.title, "深海小蓝鲸")
        XCTAssertEqual(DshMascotVariant.whaleGirl.title, "鲸鱼娘")
        XCTAssertEqual(DshMascotVariant.whale.next, .whaleGirl)
        XCTAssertEqual(DshMascotVariant.whaleGirl.next, .whale)

        var visitedDsh: Set<DshMascotVariant> = []
        var currentDsh = DshMascotVariant.whale
        for _ in 0..<DshMascotVariant.allCases.count {
            visitedDsh.insert(currentDsh)
            currentDsh = currentDsh.next
        }
        XCTAssertEqual(visitedDsh, Set(DshMascotVariant.allCases))
        XCTAssertEqual(currentDsh, .whale)

        for assetName in ["agent_mascot_dsh", "agent_mascot_dsh_girl"] {
            let image = try XCTUnwrap(
                AgentLogoView.bundledMascotImage(named: assetName),
                "缺少 dsh 3D 手办透明底 PNG 资源: \(assetName)"
            )
            XCTAssertTrue(image.isValid, "\(assetName) 图像无效")
            let hasHighResRep = image.representations.contains { rep in
                rep.pixelsWide >= 256 && rep.pixelsHigh >= 256
            }
            XCTAssertTrue(hasHighResRep, "\(assetName) 应为 256×256 级别高清图像")
        }
    }

    // MARK: - GitHub Copilot 双形态路由与资源校验

    func testCopilotMascotRoutingAndVariantCycle() throws {
        XCTAssertEqual(AgentBrand(agentType: "copilot"), .copilot)
        XCTAssertEqual(AgentBrand(agentType: "github-copilot"), .copilot)
        XCTAssertEqual(AgentBrand(agentType: "github_copilot"), .copilot)
        XCTAssertEqual(AgentBrand(agentType: "gh-copilot"), .copilot)
        XCTAssertEqual(AgentBrand(agentType: "GitHub-Copilot"), .copilot)
        XCTAssertEqual(AgentBrand.displayName(for: "copilot"), "Copilot")
        XCTAssertEqual(AgentBrand.displayName(for: "github-copilot"), "Copilot")
        XCTAssertEqual(AgentBrand.displayName(for: "gh-copilot"), "Copilot")

        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .copilot,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_copilot"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .copilot,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .triColor
            ),
            "agent_mascot_copilot_hover"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .copilot,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor,
                copilotVariant: .auto
            ),
            "agent_mascot_copilot"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .copilot,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .triColor,
                copilotVariant: .auto
            ),
            "agent_mascot_copilot_hover"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .copilot,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor,
                copilotVariant: .classic
            ),
            "agent_mascot_copilot"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .copilot,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .triColor,
                copilotVariant: .classic
            ),
            "agent_mascot_copilot"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .copilot,
                isProcessing: false,
                claudeVariant: .auto,
                piVariant: .triColor,
                copilotVariant: .hover
            ),
            "agent_mascot_copilot_hover"
        )
        XCTAssertEqual(
            AgentLogoView.mascotResourceName(
                for: .copilot,
                isProcessing: true,
                claudeVariant: .auto,
                piVariant: .triColor,
                copilotVariant: .hover
            ),
            "agent_mascot_copilot_hover"
        )

        XCTAssertEqual(VigilPreferenceKeys.copilotMascotVariant, "AgentPulse.copilotMascotVariant")
        XCTAssertEqual(CopilotMascotVariant.auto.title, "自动切换")
        XCTAssertEqual(CopilotMascotVariant.classic.title, "飞行员平视")
        XCTAssertEqual(CopilotMascotVariant.hover.title, "浮空仰视")
        XCTAssertEqual(CopilotMascotVariant.auto.next, .classic)
        XCTAssertEqual(CopilotMascotVariant.classic.next, .hover)
        XCTAssertEqual(CopilotMascotVariant.hover.next, .auto)

        var visitedCopilot: Set<CopilotMascotVariant> = []
        var currentCopilot = CopilotMascotVariant.auto
        for _ in 0..<CopilotMascotVariant.allCases.count {
            visitedCopilot.insert(currentCopilot)
            currentCopilot = currentCopilot.next
        }
        XCTAssertEqual(visitedCopilot, Set(CopilotMascotVariant.allCases))
        XCTAssertEqual(currentCopilot, .auto)

        for assetName in ["agent_mascot_copilot", "agent_mascot_copilot_hover"] {
            let image = try XCTUnwrap(
                AgentLogoView.bundledMascotImage(named: assetName),
                "缺少 copilot 3D 手办透明底 PNG 资源: \(assetName)"
            )
            XCTAssertTrue(image.isValid, "\(assetName) 图像无效")
            let hasHighResRep = image.representations.contains { rep in
                rep.pixelsWide >= 256 && rep.pixelsHigh >= 256
            }
            XCTAssertTrue(hasHighResRep, "\(assetName) 应为 256×256 级别高清图像")
        }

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

    // MARK: - 双层「玉守」像素精灵与 3D 展示台分层路由

    func testShouldUsePixelSpriteThresholdsAcrossAllStyles() {
        XCTAssertEqual(AgentLogoView.showcase3DSizeThreshold, 72)

        let belowThresholdSizes: [CGFloat] = [15, 19]
        let pixelBandSizes: [CGFloat] = [20, 32, 48, 71]
        let showcaseBandSizes: [CGFloat] = [72, 90]

        for size in belowThresholdSizes {
            XCTAssertFalse(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .auto))
            XCTAssertFalse(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .pixelSprite))
            XCTAssertFalse(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .showcase3D))
        }

        for size in pixelBandSizes {
            XCTAssertTrue(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .auto))
            XCTAssertTrue(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .pixelSprite))
            XCTAssertFalse(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .showcase3D))
        }

        for size in showcaseBandSizes {
            XCTAssertFalse(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .auto))
            XCTAssertTrue(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .pixelSprite))
            XCTAssertFalse(AgentLogoView.shouldUsePixelSprite(forSize: size, style: .showcase3D))
        }

        let defaultLogo = AgentLogoView(agentType: "claude", isProcessing: false)
        XCTAssertEqual(defaultLogo.presentationStyle, .auto)
        let pixelLogo = AgentLogoView(
            agentType: "codex",
            isProcessing: true,
            size: 90,
            isVisible: true,
            presentationStyle: .pixelSprite
        )
        XCTAssertEqual(pixelLogo.presentationStyle, .pixelSprite)
        let showcaseLogo = AgentLogoView(
            agentType: "gemini",
            isProcessing: false,
            size: 32,
            isVisible: true,
            presentationStyle: .showcase3D
        )
        XCTAssertEqual(showcaseLogo.presentationStyle, .showcase3D)
    }

    func testCanonicalMascotResourceNamesAndFallbackBaseAsset() throws {
        let expectedCanonical: [(AgentBrand, String)] = [
            (.gemini, "agent_mascot_antigravity"),
            (.claude, "agent_mascot_claude-code"),
            (.codex, "agent_mascot_codex"),
            (.pi, "agent_mascot_pi"),
            (.workbuddy, "agent_mascot_workbuddy"),
            (.dsh, "agent_mascot_dsh"),
            (.copilot, "agent_mascot_copilot"),
        ]

        for (brand, expectedName) in expectedCanonical {
            let resolved = AgentLogoView.canonicalMascotResourceName(for: brand)
            XCTAssertEqual(resolved, expectedName)
            let image = try XCTUnwrap(
                AgentLogoView.bundledMascotImage(named: resolved),
                "缺少规范 3D 手办资源: \(resolved)"
            )
            XCTAssertTrue(image.isValid)
        }

        XCTAssertEqual(AgentLogoView.fallbackMascotResourceName, "agent_mascot_base")
        let fallbackImage = try XCTUnwrap(
            AgentLogoView.bundledMascotImage(named: AgentLogoView.fallbackMascotResourceName),
            "缺少兜底「玉守」base 3D 手办资源: agent_mascot_base"
        )
        XCTAssertTrue(fallbackImage.isValid, "agent_mascot_base 图像无效")
        let hasHighResRep = fallbackImage.representations.contains { rep in
            rep.pixelsWide >= 256 && rep.pixelsHigh >= 256
        }
        XCTAssertTrue(hasHighResRep, "agent_mascot_base 应为 >= 256×256 高清图像")
    }

    func testAll16PixelSpriteStripsSliceCleanlyInto8Valid64x64Frames() throws {
        let slugs = [
            "base",
            "antigravity",
            "claude-code",
            "codex",
            "pi",
            "workbuddy",
            "dsh",
            "copilot",
        ]
        XCTAssertEqual(AgentLogoView.pixelSpriteFrameCount, 8)

        for slug in slugs {
            for state in ["work", "idle"] {
                let stripName = "agent_pixel_\(slug)_\(state)"
                let frames = try XCTUnwrap(
                    AgentLogoView.bundledPixelSpriteFrames(named: stripName),
                    "缺少或无法切片 64×64 像素精灵图条: \(stripName)"
                )
                XCTAssertEqual(frames.count, 8, "\(stripName) 帧数应严格等于 8")
                for (index, frame) in frames.enumerated() {
                    XCTAssertTrue(frame.isValid, "\(stripName) 第 \(index) 帧无效")
                    XCTAssertEqual(frame.size.width, 64, accuracy: 0.001, "\(stripName)[\(index)] 宽度应为 64")
                    XCTAssertEqual(frame.size.height, 64, accuracy: 0.001, "\(stripName)[\(index)] 高度应为 64")
                    let cgFrame = try XCTUnwrap(
                        frame.cgImage(forProposedRect: nil, context: nil, hints: nil),
                        "\(stripName)[\(index)] 无法提取 CGImage"
                    )
                    XCTAssertEqual(cgFrame.width, 64, "\(stripName)[\(index)] CGImage 宽度应为 64")
                    XCTAssertEqual(cgFrame.height, 64, "\(stripName)[\(index)] CGImage 高度应为 64")
                }
            }
        }
    }

    func testPixelSpriteStripNameMapsAllBrandsForWorkAndIdle() {
        let expected: [(AgentBrand, String, String)] = [
            (.gemini, "agent_pixel_antigravity_work", "agent_pixel_antigravity_idle"),
            (.claude, "agent_pixel_claude-code_work", "agent_pixel_claude-code_idle"),
            (.codex, "agent_pixel_codex_work", "agent_pixel_codex_idle"),
            (.pi, "agent_pixel_pi_work", "agent_pixel_pi_idle"),
            (.workbuddy, "agent_pixel_workbuddy_work", "agent_pixel_workbuddy_idle"),
            (.dsh, "agent_pixel_dsh_work", "agent_pixel_dsh_idle"),
            (.copilot, "agent_pixel_copilot_work", "agent_pixel_copilot_idle"),
        ]

        for (brand, workName, idleName) in expected {
            XCTAssertEqual(AgentLogoView.pixelSpriteStripName(for: brand, isProcessing: true), workName)
            XCTAssertEqual(AgentLogoView.pixelSpriteStripName(for: brand, isProcessing: false), idleName)
        }
    }

    func testShouldAnimatePixelSpriteVisibilityAndReduceMotionGates() {
        XCTAssertTrue(
            AgentLogoView.shouldAnimatePixelSprite(
                isVisible: true,
                drawerVisible: true,
                reduceMotion: false
            )
        )
        XCTAssertFalse(
            AgentLogoView.shouldAnimatePixelSprite(
                isVisible: false,
                drawerVisible: true,
                reduceMotion: false
            )
        )
        XCTAssertFalse(
            AgentLogoView.shouldAnimatePixelSprite(
                isVisible: true,
                drawerVisible: false,
                reduceMotion: false
            )
        )
        XCTAssertFalse(
            AgentLogoView.shouldAnimatePixelSprite(
                isVisible: true,
                drawerVisible: true,
                reduceMotion: true
            )
        )
        XCTAssertFalse(
            AgentLogoView.shouldAnimatePixelSprite(
                isVisible: false,
                drawerVisible: false,
                reduceMotion: true
            )
        )
    }

    func testPixelFrameIndexCyclesAtWorkingAndIdleFPSIncludingBeforeEpoch() {
        XCTAssertEqual(AgentLogoView.pixelWorkingFPS, 7.5, accuracy: 0.0001)
        XCTAssertEqual(AgentLogoView.pixelIdleFPS, 2.5, accuracy: 0.0001)
        XCTAssertEqual(AgentLogoView.pixelSpriteFrameInterval(isProcessing: true), 1.0 / 7.5, accuracy: 0.0001)
        XCTAssertEqual(AgentLogoView.pixelSpriteFrameInterval(isProcessing: false), 1.0 / 2.5, accuracy: 0.0001)

        let epoch = Date(timeIntervalSinceReferenceDate: 0)

        // Working: 7.5 FPS -> 16 consecutive steps cycle 0..7 twice cleanly
        let workingInterval = 1.0 / 7.5
        for step in 0..<16 {
            let date = epoch.addingTimeInterval(Double(step) * workingInterval)
            XCTAssertEqual(
                AgentLogoView.pixelFrameIndex(at: date, isProcessing: true),
                step % 8,
                "Working 7.5 FPS step \(step) 应落在帧 \(step % 8)"
            )
        }

        // Idle: 2.5 FPS -> 16 consecutive steps cycle 0..7 twice cleanly
        let idleInterval = 1.0 / 2.5
        for step in 0..<16 {
            let date = epoch.addingTimeInterval(Double(step) * idleInterval)
            XCTAssertEqual(
                AgentLogoView.pixelFrameIndex(at: date, isProcessing: false),
                step % 8,
                "Idle 2.5 FPS step \(step) 应落在帧 \(step % 8)"
            )
        }

        // Before-epoch dates wrap via positive modulo into 0..<8
        for step in 1...10 {
            let workBefore = epoch.addingTimeInterval(-Double(step) * workingInterval + 0.01)
            let workIdx = AgentLogoView.pixelFrameIndex(at: workBefore, isProcessing: true)
            XCTAssertTrue((0..<8).contains(workIdx))

            let idleBefore = epoch.addingTimeInterval(-Double(step) * idleInterval + 0.01)
            let idleIdx = AgentLogoView.pixelFrameIndex(at: idleBefore, isProcessing: false)
            XCTAssertTrue((0..<8).contains(idleIdx))
        }

        // Specific before-epoch modulo check: -0.1s at 2.5 FPS => floor(-0.25) = -1 => frame 7
        XCTAssertEqual(
            AgentLogoView.pixelFrameIndex(at: epoch.addingTimeInterval(-0.1), isProcessing: false),
            7
        )
        // -0.45s at 2.5 FPS => floor(-1.125) = -2 => frame 6
        XCTAssertEqual(
            AgentLogoView.pixelFrameIndex(at: epoch.addingTimeInterval(-0.45), isProcessing: false),
            6
        )
    }
}
