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
}
