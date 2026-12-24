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

    // MARK: - 未知 / 长尾 OTLP 宿主全尺寸兜底素体玉守

    @MainActor
    func testUnrecognizedOtlpAgentsFallbackToBaseYushouAcrossSizesColorsAndGrouping() throws {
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
            XCTAssertFalse(AgentLogoView.isRecognizedBrand(agentType: slug), "\(slug) 应走素体玉守兜底")
            XCTAssertEqual(AgentBrand.displayName(for: slug), expectedName)
            XCTAssertNotEqual(AgentBrand.accentColor(for: slug), piAccent, "\(slug) 不得复用 Pi 珊瑚红")
            XCTAssertEqual(
                DataSourcesSessionGrouping.normalizedBrandKey(for: slug),
                slug,
                "\(slug) 不得被统计并入 pi"
            )
        }

        // 三个尺寸档位（< 20pt 折叠态小标 / 36pt 像素动画 / 96pt 3D 手办）均须无崩溃离屏渲染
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
                "素体玉守在 size=\(size) style=\(style) 下离屏渲染失败"
            )
        }
    }

    // MARK: - 灵动岛任务卡 8pt 网格与玉守布局盒解耦防裁切校验

    func testWaveCardHeaderMascotDecoupledGridHasZeroClippingAcrossAllSprites() throws {
        let cardPaddingX: CGFloat = 16
        let cardPaddingY: CGFloat = 12
        let headerSpacing: CGFloat = 8
        let cardContentSpacing: CGFloat = 8
        let rightColumnAxis: CGFloat = 64

        let multiLine = WaveCard.headerMascotMetrics(hasSecondaryHeaderContent: true)
        let singleLine = WaveCard.headerMascotMetrics(hasSecondaryHeaderContent: false)

        // 1. 严格 4pt/8pt 网格与右侧正文轴线锁死在 x = 64pt；单双行统一 48pt 视觉尺寸
        XCTAssertEqual(multiLine.layoutWidth, 40)
        XCTAssertEqual(multiLine.layoutHeight, 40)
        XCTAssertEqual(multiLine.visualSize, 48)
        XCTAssertEqual(multiLine.opticalOffsetX, -4)
        XCTAssertEqual(multiLine.opticalOffsetY, -2)
        XCTAssertEqual(cardPaddingX + multiLine.layoutWidth + headerSpacing, rightColumnAxis)

        XCTAssertEqual(singleLine.layoutWidth, 40)
        XCTAssertEqual(singleLine.layoutHeight, 36)
        XCTAssertEqual(singleLine.visualSize, 48)
        XCTAssertEqual(singleLine.opticalOffsetX, -4)
        XCTAssertEqual(singleLine.opticalOffsetY, -2)
        XCTAssertEqual(cardPaddingX + singleLine.layoutWidth + headerSpacing, rightColumnAxis)

        // 2. 视觉尺寸解耦放大，但布局盒绝不撑高头部
        XCTAssertGreaterThan(multiLine.visualSize, multiLine.layoutHeight)
        XCTAssertGreaterThan(singleLine.visualSize, singleLine.layoutHeight)

        // 3. 遍历全部 16 套像素精灵帧的实际非透明像素包围盒，验证上下左右均不裁切且不与 x=64pt 正文碰撞
        let stripNames = [
            "agent_pixel_base_idle", "agent_pixel_base_work",
            "agent_pixel_antigravity_idle", "agent_pixel_antigravity_work",
            "agent_pixel_claude-code_idle", "agent_pixel_claude-code_work",
            "agent_pixel_codex_idle", "agent_pixel_codex_work",
            "agent_pixel_pi_idle", "agent_pixel_pi_work",
            "agent_pixel_workbuddy_idle", "agent_pixel_workbuddy_work",
            "agent_pixel_dsh_idle", "agent_pixel_dsh_work",
            "agent_pixel_copilot_idle", "agent_pixel_copilot_work",
        ]

        for stripName in stripNames {
            let frames = try XCTUnwrap(
                AgentLogoView.bundledPixelSpriteFrames(named: stripName),
                "缺少像素精灵帧: \(stripName)"
            )
            XCTAssertFalse(frames.isEmpty, "\(stripName) 帧为空")

            var unionMinX = Int.max
            var unionMinY = Int.max
            var unionMaxX = Int.min
            var unionMaxY = Int.min
            var frameDim = 64

            for frame in frames {
                let cg = try XCTUnwrap(frame.cgImage(forProposedRect: nil, context: nil, hints: nil))
                frameDim = cg.height
                let width = cg.width
                let height = cg.height
                var rgba = [UInt8](repeating: 0, count: width * height * 4)
                let colorSpace = CGColorSpaceCreateDeviceRGB()
                let ctx = try XCTUnwrap(
                    CGContext(
                        data: &rgba,
                        width: width,
                        height: height,
                        bitsPerComponent: 8,
                        bytesPerRow: width * 4,
                        space: colorSpace,
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                    )
                )
                ctx.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))

                for y in 0..<height {
                    for x in 0..<width {
                        if rgba[(y * width + x) * 4 + 3] > 0 {
                            if x < unionMinX { unionMinX = x }
                            if y < unionMinY { unionMinY = y }
                            if x + 1 > unionMaxX { unionMaxX = x + 1 }
                            if y + 1 > unionMaxY { unionMaxY = y + 1 }
                        }
                    }
                }
            }

            XCTAssertLessThan(unionMinX, unionMaxX, "\(stripName) 未找到非透明像素")
            let dim = CGFloat(frameDim)

            for (label, metrics) in [("multiLine", multiLine), ("singleLine", singleLine)] {
                let scale = metrics.visualSize / dim
                let centerX = cardPaddingX + metrics.layoutWidth / 2 + metrics.opticalOffsetX
                let centerY = cardPaddingY + metrics.layoutHeight / 2 + metrics.opticalOffsetY
                let spriteOriginX = centerX - metrics.visualSize / 2
                let spriteOriginY = centerY - metrics.visualSize / 2

                let opaqueLeft = spriteOriginX + CGFloat(unionMinX) * scale
                let opaqueRight = spriteOriginX + CGFloat(unionMaxX) * scale
                let opaqueTop = spriteOriginY + CGFloat(unionMinY) * scale
                let opaqueBottom = spriteOriginY + CGFloat(unionMaxY) * scale
                let minCardHeight = cardPaddingY * 2 + metrics.layoutHeight
                let hairlineY = cardPaddingY + metrics.layoutHeight + cardContentSpacing

                XCTAssertGreaterThanOrEqual(
                    opaqueLeft, 4.0,
                    "\(stripName) (\(label)) 左缘越界: \(opaqueLeft)"
                )
                XCTAssertLessThanOrEqual(
                    opaqueRight, rightColumnAxis - 4.0,
                    "\(stripName) (\(label)) 右缘侵入 x=64pt 正文列: \(opaqueRight)"
                )
                XCTAssertGreaterThanOrEqual(
                    opaqueTop, 4.0,
                    "\(stripName) (\(label)) 顶部耳尖/特效过近或被裁切: \(opaqueTop)"
                )
                XCTAssertLessThanOrEqual(
                    opaqueBottom, minCardHeight - 4.0,
                    "\(stripName) (\(label)) 底部越界: \(opaqueBottom) vs \(minCardHeight)"
                )
                XCTAssertLessThanOrEqual(
                    opaqueBottom, hairlineY - 2.0,
                    "\(stripName) (\(label)) 脚底紧贴或侵入分割线: \(opaqueBottom) vs \(hairlineY)"
                )
            }
        }
    }

    // MARK: - 空闲态随机三位玉守舞台与旧回落屏蔽校验

    @MainActor
    func testIdleYushouStageCardTrioSelectionAnimationGatingAndRender() throws {
        // 1. 所有 7 位候选玉守均具备 8 帧空闲像素精灵
        XCTAssertEqual(IdleYushouStageCard.candidateAgentTypes.count, 7)
        for agentType in IdleYushouStageCard.candidateAgentTypes {
            let frames = IdleYushouStageCard.idleFrames(for: agentType)
            XCTAssertEqual(
                frames.count,
                AgentLogoView.pixelSpriteFrameCount,
                "空闲玉守候选 \(agentType) 缺少完整 8 帧 idle 动画"
            )
        }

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
