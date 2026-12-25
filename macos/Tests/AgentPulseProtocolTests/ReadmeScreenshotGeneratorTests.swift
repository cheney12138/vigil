import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class ReadmeScreenshotGeneratorTests: XCTestCase {

    private static let envKey = "VIGIL_GENERATE_README_SCREENSHOTS"

    private func makeIsolatedDefaults() -> (suiteName: String, defaults: UserDefaults) {
        let suiteName = "ReadmeScreenshotGeneratorTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defaults.set(true, forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide)
        return (suiteName, defaults)
    }

    private func makeConnectedStore(defaults: UserDefaults) -> PulseStore {
        let client = PulseSocketClient(socketPath: "/tmp/vigil-readme-gen-\(UUID().uuidString).sock")
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.handleConnectionStatusChanged(true)
        store.isExpanded = true
        store.visualExpanded = true
        return store
    }

    private func repoRootURL() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .deletingLastPathComponent() // repo root
    }

    private func outputURL(filename: String) throws -> URL {
        let dir = repoRootURL().appendingPathComponent("assets/readme", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(filename)
    }

    private func opticalEyesBrandURL(filename: String) throws -> URL {
        let dir = repoRootURL().appendingPathComponent("assets/brand/optical-eyes", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(filename)
    }

    private func collectMetalEyeViews(in root: NSView) -> [OpticalEyesMetalNSView] {
        var result: [OpticalEyesMetalNSView] = []
        if let eyeView = root as? OpticalEyesMetalNSView {
            if !eyeView.isHiddenOrHasHiddenAncestor && eyeView.bounds.width >= 1 && eyeView.bounds.height >= 1 {
                result.append(eyeView)
            }
        }
        for subview in root.subviews {
            result.append(contentsOf: collectMetalEyeViews(in: subview))
        }
        return result
    }

    private func compositeMetalEyes(
        from hostingView: NSView,
        into rep: NSBitmapImageRep,
        canvasSize: CGSize,
        scale: CGFloat = 2.0
    ) {
        let eyeViews = collectMetalEyeViews(in: hostingView)
        guard !eyeViews.isEmpty,
              let graphicsContext = NSGraphicsContext(bitmapImageRep: rep) else {
            return
        }

        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = graphicsContext
        let cg = graphicsContext.cgContext
        cg.interpolationQuality = .high

        for eyeView in eyeViews {
            guard let uniforms = eyeView.currentUniformsForSnapshot else { continue }
            let rectInHost = hostingView.convert(eyeView.bounds, from: eyeView)
            guard rectInHost.intersects(hostingView.bounds),
                  rectInHost.width >= 1,
                  rectInHost.height >= 1 else {
                continue
            }
            let pixelW = max(1, Int((rectInHost.width * scale).rounded()))
            let pixelH = max(1, Int((rectInHost.height * scale).rounded()))
            guard let cgImage = OpticalEyesMetalPipeline.shared.renderOffscreenCGImage(
                uniforms: uniforms,
                pixelWidth: pixelW,
                pixelHeight: pixelH
            ) else {
                continue
            }

            let drawRect = hostingView.isFlipped
                ? NSRect(
                    x: rectInHost.minX,
                    y: canvasSize.height - rectInHost.maxY,
                    width: rectInHost.width,
                    height: rectInHost.height
                )
                : rectInHost
            cg.draw(cgImage, in: drawRect)
        }

        NSGraphicsContext.restoreGraphicsState()
    }

    private func renderToPng<V: View>(
        _ view: V,
        size: CGSize,
        to url: URL,
        settleTicks: Int = 6,
        tickSeconds: TimeInterval = 0.06
    ) throws {
        _ = NSApplication.shared
        let hostingView = NSHostingView(
            rootView: view.environment(\.vigilDrawerVisible, true)
        )
        hostingView.frame = NSRect(origin: .zero, size: size)
        hostingView.appearance = NSAppearance(named: .darkAqua)

        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.isOpaque = false
        window.backgroundColor = .clear
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = hostingView
        window.orderBack(nil)
        defer {
            window.contentView = nil
            window.orderOut(nil)
        }

        // Pump run loop briefly so SwiftUI ScrollViews, async probes, and layout transitions settle.
        for _ in 0..<settleTicks {
            hostingView.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: tickSeconds))
        }

        let pixelWidth = Int(size.width * 2.0)
        let pixelHeight = Int(size.height * 2.0)
        let rep = try XCTUnwrap(
            NSBitmapImageRep(
                bitmapDataPlanes: nil,
                pixelsWide: pixelWidth,
                pixelsHigh: pixelHeight,
                bitsPerSample: 8,
                samplesPerPixel: 4,
                hasAlpha: true,
                isPlanar: false,
                colorSpaceName: .deviceRGB,
                bytesPerRow: 0,
                bitsPerPixel: 0
            ),
            "Failed to allocate 2x NSBitmapImageRep for \(url.lastPathComponent)"
        )
        rep.size = size
        hostingView.cacheDisplay(in: hostingView.bounds, to: rep)
        compositeMetalEyes(from: hostingView, into: rep, canvasSize: size, scale: 2.0)

        let pngData = try XCTUnwrap(
            rep.representation(using: .png, properties: [:]),
            "Failed to encode PNG for \(url.lastPathComponent)"
        )
        try pngData.write(to: url, options: .atomic)
    }

    // MARK: - Presentation Stages

    private func notchPresentationStage<Content: View>(
        width: CGFloat,
        height: CGFloat,
        @ViewBuilder content: () -> Content
    ) -> some View {
        let notchShape = NotchShape(
            topEarWidth: NotchShape.expandedEarWidth,
            bottomRadius: NotchShape.expandedCornerRadius
        )
        let stageRadius: CGFloat = 18

        return ZStack(alignment: .top) {
            LinearGradient(
                colors: [
                    Color(agentPulseHex: 0x0B0F17),
                    Color(agentPulseHex: 0x111827),
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )

            ZStack(alignment: .top) {
                notchShape.fill(PulsePalette.island)

                notchShape.fill(
                    LinearGradient(
                        colors: [Color.white.opacity(0.045), Color.white.opacity(0.012)],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )

                content()
                    .frame(width: width, height: height, alignment: .top)
                    .clipShape(notchShape)

                notchShape.stroke(Color.white.opacity(0.11), lineWidth: 1)
            }
            .frame(width: width, height: height, alignment: .top)
            .padding(.horizontal, 28)
            .padding(.bottom, 28)
        }
        .frame(width: width + 56, height: height + 28, alignment: .top)
        .clipShape(RoundedRectangle(cornerRadius: stageRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: stageRadius, style: .continuous)
                .stroke(Color.white.opacity(0.12), lineWidth: 1)
        )
        .environment(\.colorScheme, .dark)
    }

    private func settingsPresentationStage<Content: View>(
        width: CGFloat = 940,
        height: CGFloat = 660,
        embedInScrollView: Bool = false,
        @ViewBuilder content: () -> Content
    ) -> some View {
        let windowShape = RoundedRectangle(cornerRadius: 14, style: .continuous)

        return ZStack {
            Color(agentPulseHex: 0x0B0F17)

            ZStack(alignment: .topLeading) {
                content()
                    .frame(width: width, height: height)

                HStack(spacing: 8) {
                    Circle()
                        .fill(Color(agentPulseHex: 0xFF5F57))
                        .frame(width: 12, height: 12)
                    Circle()
                        .fill(Color(agentPulseHex: 0xFEBC2E))
                        .frame(width: 12, height: 12)
                    Circle()
                        .fill(Color(agentPulseHex: 0x28C840))
                        .frame(width: 12, height: 12)
                }
                .padding(.leading, 16)
                .padding(.top, 14)
            }
            .frame(width: width, height: height)
            .clipShape(windowShape)
            .overlay(
                windowShape.stroke(Color.white.opacity(0.14), lineWidth: 1)
            )
            .padding(20)
        }
        .frame(width: width + 40, height: height + 40)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, embedInScrollView)
    }

    // MARK: - Entry Point

    func testGenerateReadmeScreenshotsWhenOptedIn() throws {
        guard ProcessInfo.processInfo.environment[Self.envKey] == "1" else {
            return
        }

        try generateNotchApprovalHero()
        try generateNotchQaAndHygiene()
        try generateNotchTopologyTree()
        try generateOpticalEyesBrandAssets()
        try generateSettingsRulesWorkbench()
        try generateSettingsCostAudit()
        try generateSettingsExperienceAssets()
    }

    // MARK: - 0B. assets/brand/optical-eyes/*.png

    private func generateOpticalEyesBrandAssets() throws {
        // 1. 逐款输出 9 枚高锐度 OLED 徽章（7 接入宿主 + 2 通用兜底原型）
        for specimen in OpticalEyeSpecimen.allCases {
            let badgeView = ZStack {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Color(agentPulseHex: 0x050608))
                OpticalEyesView(
                    specimen: specimen,
                    emotion: .idle,
                    engine: .scanline,
                    width: 84,
                    height: 50,
                    isVisible: true,
                    gazeEnabled: false
                )
            }
            .frame(width: 104, height: 62)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(Color.white.opacity(0.12), lineWidth: 1)
            )
            .environment(\.colorScheme, .dark)

            try renderToPng(
                badgeView,
                size: CGSize(width: 104, height: 62),
                to: opticalEyesBrandURL(filename: "\(specimen.slug).png"),
                settleTicks: 4,
                tickSeconds: 0.03
            )
        }

        // 2. 输出双引擎（扫描线 vs 点阵）与 8 态表情预览横幅
        let previewEmotions: [(OpticalEyeEmotion, String)] = [
            (.idle, "值守"),
            (.working, "执行"),
            (.waiting, "待批"),
            (.alert, "急刹"),
            (.suspicious, "抓作弊"),
            (.verified, "验真"),
            (.happy, "开心"),
            (.sleep, "休眠"),
        ]
        let showcaseView = ZStack {
            Color(agentPulseHex: 0x07090D)
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("微光扫描线光学 · Scanline（默认）")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Color.white.opacity(0.76))
                        HStack(spacing: 10) {
                            ForEach([OpticalEyeSpecimen.claudeCode, .codex, .antigravity, .copilot], id: \.id) { spec in
                                OpticalEyesView(specimen: spec, emotion: .idle, engine: .scanline, width: 76, height: 44, isVisible: true, gazeEnabled: false)
                                    .frame(width: 86, height: 50)
                                    .background(Color(agentPulseHex: 0x020305), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
                            }
                        }
                    }

                    Rectangle()
                        .fill(Color.white.opacity(0.08))
                        .frame(width: 1, height: 66)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("高密度精密点阵 · Dot-Matrix")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Color.white.opacity(0.76))
                        HStack(spacing: 10) {
                            ForEach([OpticalEyeSpecimen.pi, .workbuddy, .deepseek, .vigilPrime], id: \.id) { spec in
                                OpticalEyesView(specimen: spec, emotion: .idle, engine: .dotMatrix, width: 76, height: 44, isVisible: true, gazeEnabled: false)
                                    .frame(width: 86, height: 50)
                                    .background(Color(agentPulseHex: 0x020305), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
                            }
                        }
                    }
                }

                Rectangle()
                    .fill(Color.white.opacity(0.07))
                    .frame(height: 1)

                VStack(alignment: .leading, spacing: 6) {
                    Text("8 态 120Hz 物理阻尼表情与色彩过渡 · 静态 0 Hz 零 GPU 提交")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.76))
                    HStack(spacing: 10) {
                        ForEach(previewEmotions, id: \.0.rawValue) { emo, label in
                            VStack(spacing: 5) {
                                OpticalEyesView(specimen: .claudeCode, emotion: emo, engine: .scanline, width: 72, height: 42, isVisible: true, gazeEnabled: false)
                                    .frame(width: 84, height: 48)
                                    .background(Color(agentPulseHex: 0x020305), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
                                Text(label)
                                    .font(.system(size: 10, weight: .medium))
                                    .foregroundStyle(Color.white.opacity(0.58))
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 22)
            .padding(.vertical, 18)
        }
        .frame(width: 806, height: 214)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(Color.white.opacity(0.12), lineWidth: 1)
        )
        .environment(\.colorScheme, .dark)

        try renderToPng(
            showcaseView,
            size: CGSize(width: 806, height: 214),
            to: opticalEyesBrandURL(filename: "optical-eyes-showcase.png"),
            settleTicks: 4,
            tickSeconds: 0.03
        )
    }

    // MARK: - 1. notch-approval-hero.png

    private func generateNotchApprovalHero() throws {
        let (suiteName, defaults) = makeIsolatedDefaults()
        let store = makeConnectedStore(defaults: defaults)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let paymentsWave = WorkWave(
            id: "wave-payments-hero",
            mode: .singleTurn,
            title: "实现订单幂等重试与限流单元测试",
            summary: "已完成幂等键与令牌桶限流改造并通过 18 项单测，准备推送合入主干。",
            decisionNote: nil,
            userPrompt: "实现订单幂等重试与限流单元测试",
            agentTypes: ["claude-code"],
            orchestratorAgentType: nil,
            startedAt: nowMs - 42_000,
            endedAt: nil,
            isRunning: true,
            runningWorkerCount: 1,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .runtimeProbed,
            actionCount: 7,
            mutationCount: 3,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: [
                "/Users/dev/payments-api/src/checkout/retry.ts",
                "/Users/dev/payments-api/src/checkout/limiter.ts",
                "/Users/dev/payments-api/tests/checkout.test.ts",
            ],
            inspectedFiles: [],
            primarySessionId: "sess-payments-1",
            primaryTurnId: "turn-payments-1",
            turnNumber: 3,
            dominantPhase: .verifying,
            microSteps: [
                TurnMicroStep(phase: .mutating, actionCount: 4, verifyPassCount: 0, verifyFailCount: 0, mutationCount: 3, probeCount: 0),
                TurnMicroStep(phase: .verifying, actionCount: 2, verifyPassCount: 1, verifyFailCount: 0, mutationCount: 0, probeCount: 0),
            ],
            cacheHit: true,
            workers: [
                WaveWorkerSummary(
                    sessionId: "sess-payments-1",
                    agentType: "claude-code",
                    role: nil,
                    roleTitle: "Claude Code",
                    promptSnippet: "实现订单幂等重试与限流单元测试",
                    liveState: .waitingUser,
                    isRunning: true,
                    health: .healthy,
                    evidenceLevel: .runtimeProbed,
                    turnId: "turn-payments-1",
                    representativeEpisodeId: nil,
                    stageTitle: "等待审批推送",
                    whatChanged: nil,
                    decisionNote: nil,
                    cacheHit: true,
                    startedAt: nowMs - 42_000,
                    endedAt: nil,
                    actionCount: 7,
                    mutationCount: 3,
                    verifyPassCount: 1,
                    verifyFailCount: 0,
                    microSteps: [],
                    touchedFiles: [],
                    inspectedFiles: [],
                    steeringGuidance: nil,
                    externalTask: nil
                ),
            ],
            steeringGuidance: nil,
            timeline: [
                TurnTimelineStep(id: "t1", ts: nowMs - 30_000, kind: "edit", label: "修改 retry.ts 与 limiter.ts", status: "ok"),
                TurnTimelineStep(id: "t2", ts: nowMs - 14_000, kind: "verify", label: "vitest run tests/checkout.test.ts (18/18)", status: "ok", durationMs: 3200),
            ],
            codeChanges: [
                FileChangeSummary(path: "src/checkout/retry.ts", addedLines: 48, removedLines: 12, symbols: ["withIdempotencyRetry"], editCount: 2),
                FileChangeSummary(path: "src/checkout/limiter.ts", addedLines: 34, removedLines: 6, symbols: ["TokenBucketLimiter"], editCount: 1),
            ],
            subagents: nil,
            currentStepStartedAt: nowMs - 6_000,
            currentStepLabel: "等待确认 git push",
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: nil,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: false
        )

        let infraWave = WorkWave(
            id: "wave-infra-hero",
            mode: .singleTurn,
            title: "检查生产集群 HPA 扩容策略",
            summary: "",
            decisionNote: nil,
            userPrompt: "检查生产集群 HPA 扩容策略",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: nowMs - 18_000,
            endedAt: nil,
            isRunning: true,
            runningWorkerCount: 1,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .staticOnly,
            actionCount: 3,
            mutationCount: 0,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: ["k8s/prod/hpa.yaml"],
            primarySessionId: "sess-infra-1",
            primaryTurnId: "turn-infra-1",
            turnNumber: 1,
            dominantPhase: .exploring,
            microSteps: [],
            cacheHit: nil,
            workers: [
                WaveWorkerSummary(
                    sessionId: "sess-infra-1",
                    agentType: "codex",
                    role: nil,
                    roleTitle: "Codex",
                    promptSnippet: "检查生产集群 HPA 扩容策略",
                    liveState: .executingTool,
                    isRunning: true,
                    health: .healthy,
                    evidenceLevel: .staticOnly,
                    turnId: "turn-infra-1",
                    representativeEpisodeId: nil,
                    stageTitle: nil,
                    whatChanged: nil,
                    decisionNote: nil,
                    cacheHit: nil,
                    startedAt: nowMs - 18_000,
                    endedAt: nil,
                    actionCount: 3,
                    mutationCount: 0,
                    verifyPassCount: 0,
                    verifyFailCount: 0,
                    microSteps: [],
                    touchedFiles: [],
                    inspectedFiles: [],
                    steeringGuidance: nil,
                    externalTask: nil
                ),
            ],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: nowMs - 5_000,
            currentStepLabel: "比对集群阈值配置",
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: nil,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: false
        )

        let webWave = WorkWave(
            id: "wave-web-hero",
            mode: .singleTurn,
            title: "重构结账页状态管理与无障碍焦点流",
            summary: "已完成重构并通过端到端检查。",
            decisionNote: nil,
            userPrompt: "重构结账页状态管理与无障碍焦点流",
            agentTypes: ["antigravity"],
            orchestratorAgentType: nil,
            startedAt: nowMs - 240_000,
            endedAt: nowMs - 120_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 9,
            mutationCount: 3,
            verifyPassCount: 2,
            verifyFailCount: 0,
            touchedFiles: ["src/pages/Checkout.tsx"],
            inspectedFiles: [],
            primarySessionId: "sess-web-1",
            primaryTurnId: "turn-web-1",
            turnNumber: 4,
            dominantPhase: .verifying,
            microSteps: [],
            cacheHit: true,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "改 2 文件 · 类型检查与单测全部通过",
                mutatedSourceFiles: 2,
                gitReconciled: true
            ),
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: false
        )

        let wsPayments = WorkspaceSummary(
            id: "ws-payments",
            projectName: "payments-api",
            cwd: "/Users/dev/payments-api",
            agentTypes: ["claude-code"],
            primarySessionId: "sess-payments-1",
            isBusy: true,
            activeWorkerCount: 1,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: nowMs,
            headline: "实现订单幂等重试与限流单元测试",
            waves: [paymentsWave]
        )

        let wsInfra = WorkspaceSummary(
            id: "ws-infra",
            projectName: "infra-k8s",
            cwd: "/Users/dev/infra-k8s",
            agentTypes: ["codex"],
            primarySessionId: "sess-infra-1",
            isBusy: true,
            activeWorkerCount: 1,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: nowMs - 10_000,
            headline: "检查生产集群 HPA 扩容策略",
            waves: [infraWave]
        )

        let wsWeb = WorkspaceSummary(
            id: "ws-web",
            projectName: "web-console",
            cwd: "/Users/dev/web-console",
            agentTypes: ["antigravity"],
            primarySessionId: "sess-web-1",
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: nowMs - 120_000,
            headline: "重构结账页状态管理与无障碍焦点流",
            waves: [webWave]
        )

        let policyRequest = InteractionRequest(
            requestId: "req-policy-merge-master",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-payments-1",
            cwd: "/Users/dev/payments-api",
            projectName: "payments-api",
            toolName: "Bash",
            createdAt: nowMs - 4_000,
            expiresAt: 0,
            command: "git push origin feature/checkout-v2:master",
            reason: "【仓库门禁 · vigil-preset-confirm-merge-to-master】禁止开发分支（feature/dev 等非 master 分支）直接合入 master / origin/master，需人工审批放行",
            origin: .vigilPolicyHook,
            transport: .protocolHook,
            presentationMode: .policyGate,
            policyRuleLabel: "vigil-preset-confirm-merge-to-master"
        )

        store.applySnapshot(
            sessions: [],
            workspaces: [wsPayments, wsInfra, wsWeb],
            pendingInteractions: [policyRequest]
        )
        store.selectWorkspace("ws-payments")

        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: false,
            notchWidth: 180,
            notchHeight: 28,
            collapsedSize: CGSize(width: 240, height: 28),
            expandedSize: CGSize(width: 620, height: 425)
        )

        let view = notchPresentationStage(width: 620, height: 425) {
            ExpandedDrawerView(store: store, metrics: metrics, onCollapse: {})
                .environment(store)
        }

        try renderToPng(
            view,
            size: CGSize(width: 620 + 56, height: 425 + 28),
            to: outputURL(filename: "notch-approval-hero.png"),
            settleTicks: 10,
            tickSeconds: 0.06
        )
    }

    // MARK: - 2. notch-qa-and-hygiene.png

    private func generateNotchQaAndHygiene() throws {
        let (suiteName, defaults) = makeIsolatedDefaults()
        let store = makeConnectedStore(defaults: defaults)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let nowMs = Date().timeIntervalSince1970 * 1000.0

        let rootRequirement = ExternalTaskContext(
            issueId: "issue-pay-42",
            identifier: "PAY-42",
            title: "结算网关韧性与测试加固",
            issueTree: nil,
            ownership: .mine
        )

        let settledPassWave = WorkWave(
            id: "wave-qa-pass",
            mode: .singleTurn,
            title: "实现订单幂等重试与令牌桶限流",
            summary: "",
            decisionNote: nil,
            userPrompt: "实现订单幂等重试与令牌桶限流，并补齐 18 项单元测试",
            agentTypes: ["claude-code"],
            orchestratorAgentType: nil,
            startedAt: nowMs - 185_000,
            endedAt: nowMs - 20_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .watch,
            evidenceLevel: .verifiedPass,
            actionCount: 11,
            mutationCount: 4,
            verifyPassCount: 2,
            verifyFailCount: 0,
            touchedFiles: [
                "src/checkout/retry.ts",
                "src/checkout/limiter.ts",
                "tests/checkout.test.ts",
                "package.json",
            ],
            inspectedFiles: [],
            primarySessionId: "sess-qa-claude",
            primaryTurnId: "turn-qa-1",
            turnNumber: 14,
            dominantPhase: .verifying,
            microSteps: [],
            cacheHit: true,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "改 4 文件 · 18/18 单测通过",
                mutatedSourceFiles: 4,
                gitReconciled: true
            ),
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: "已完成订单幂等重试与限流器改造，18/18 单测通过。",
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: ExternalTaskContext(
                issueId: "issue-pay-43",
                identifier: "PAY-43",
                title: "订单幂等重试与限流器单测",
                ownership: .mine
            ),
            hasAiNarrative: false,
            liveTelemetry: nil,
            sessionHygiene: SessionHygieneReport(
                sessionId: "sess-qa-claude",
                level: "watch",
                headline: "上下文 392K / 1M · 建议先 /compact 减负",
                summary: "上下文 392K / 1M · 缓存命中 98.6%",
                reasons: [
                    SessionHygieneReason(
                        code: .contextFillHigh,
                        severity: "watch",
                        label: "上下文水位偏高",
                        detail: "缓存命中 98.6% · 压缩基线健康，/compact 后可回落至 ~45K"
                    )
                ],
                compactionCount: 1,
                contextFillRatio: 0.392,
                postCompactionFloorRatio: 0.045,
                postCompactionFloorTokens: 45_000,
                sessionAgeHours: 1.4,
                turnCount: 14,
                latestContextTokens: 392_000,
                contextWindowTokens: 1_000_000,
                recentCacheHitRatio: 0.986
            )
        )

        let settledUnverifiedWave = WorkWave(
            id: "wave-qa-unverified",
            mode: .singleTurn,
            title: "迁移 Webhook 签名验签中间件至 HMAC-SHA256",
            summary: "",
            decisionNote: nil,
            userPrompt: "迁移 Webhook 签名验签中间件至 HMAC-SHA256",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: nowMs - 95_000,
            endedAt: nowMs - 8_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .watch,
            evidenceLevel: .unverifiedMutation,
            actionCount: 5,
            mutationCount: 2,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: [
                "src/webhook/verify.ts",
                "src/webhook/router.ts",
            ],
            inspectedFiles: [],
            primarySessionId: "sess-qa-codex",
            primaryTurnId: "turn-qa-2",
            turnNumber: 4,
            dominantPhase: .mutating,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: DeliveryReceipt(
                verdict: "unverified_mutation",
                summary: "改 2 文件 · 末次改动后未跑校验",
                mutatedSourceFiles: 2,
                followUpPrompt: "请补跑 npm run typecheck && npm test 验证 Webhook 验签改动",
                gitReconciled: true
            ),
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: ExternalTaskContext(
                issueId: "issue-pay-44",
                identifier: "PAY-44",
                title: "Webhook 签名验签中间件迁移",
                ownership: .mine
            ),
            hasAiNarrative: false
        )

        let wsPayments = WorkspaceSummary(
            id: "ws-payments",
            projectName: "payments-api",
            cwd: "/Users/dev/payments-api",
            agentTypes: ["claude-code", "codex"],
            primarySessionId: "sess-qa-claude",
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 2,
            health: .watch,
            lastActivityAt: nowMs,
            headline: "改 4 文件 · 18/18 单测通过",
            waves: [settledPassWave, settledUnverifiedWave],
            externalTaskRequirement: rootRequirement
        )

        let wsInfra = WorkspaceSummary(
            id: "ws-infra",
            projectName: "infra-k8s",
            cwd: "/Users/dev/infra-k8s",
            agentTypes: ["codex"],
            primarySessionId: "sess-infra-idle",
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: nowMs - 300_000,
            headline: "HPA 阈值巡检完成",
            waves: []
        )

        store.applySnapshot(sessions: [], workspaces: [wsPayments, wsInfra])
        store.selectWorkspace("ws-payments")

        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: false,
            notchWidth: 180,
            notchHeight: 28,
            collapsedSize: CGSize(width: 240, height: 28),
            expandedSize: CGSize(width: 620, height: 365)
        )

        let view = notchPresentationStage(width: 620, height: 365) {
            ExpandedDrawerView(store: store, metrics: metrics, onCollapse: {})
                .environment(store)
        }

        try renderToPng(
            view,
            size: CGSize(width: 620 + 56, height: 365 + 28),
            to: outputURL(filename: "notch-qa-and-hygiene.png")
        )
    }

    // MARK: - 3. notch-topology-tree.png

    private func generateNotchTopologyTree() throws {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let rootNode = AgentTopologyNode(
            id: "node-root",
            parentId: nil,
            depth: 0,
            kind: .orchestrator,
            sessionId: "sess-topo-root",
            agentType: "claude-code",
            label: "重构审批门禁并补齐单测",
            taskSnippet: nil,
            status: .running,
            phase: .verifying,
            health: .healthy,
            startedAt: nowMs - 68_000,
            endedAt: nil,
            errorCount: 0,
            touchedFiles: [],
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: 68_000,
                activeMs: 62_000,
                blockedMs: 0,
                durationShare: 1.0,
                isCriticalPath: true
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .inProgress,
                summary: "",
                claimedCompleted: false,
                mutatedSourceFiles: 0
            )
        )

        let runningWorker = AgentTopologyNode(
            id: "node-worker-running",
            parentId: "node-root",
            depth: 1,
            kind: .worker,
            sessionId: "sess-topo-run",
            agentType: "claude-code",
            label: "实现策略解析与求值",
            taskSnippet: nil,
            status: .running,
            phase: .verifying,
            health: .healthy,
            startedAt: nowMs - 38_000,
            endedAt: nil,
            errorCount: 0,
            touchedFiles: [
                "/Users/dev/payments-api/src/policy/parser.ts",
                "/Users/dev/payments-api/src/policy/evaluator.ts",
            ],
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: 38_000,
                activeMs: 38_000,
                blockedMs: 0,
                durationShare: 0.56,
                isCriticalPath: true
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .inProgress,
                summary: "",
                claimedCompleted: false,
                mutatedSourceFiles: 2,
                verifyPassCount: 0,
                verifyFailCount: 0
            )
        )

        let doneWorker = AgentTopologyNode(
            id: "node-worker-done",
            parentId: "node-root",
            depth: 1,
            kind: .worker,
            sessionId: "sess-topo-done",
            agentType: "codex",
            label: "补齐门禁判定与边界单测",
            taskSnippet: nil,
            status: .done,
            phase: .verifying,
            health: .healthy,
            startedAt: nowMs - 54_000,
            endedAt: nowMs - 3_000,
            errorCount: 0,
            touchedFiles: [
                "/Users/dev/payments-api/src/policy/parser.ts",
                "/Users/dev/payments-api/tests/policy.test.ts",
            ],
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: 51_000,
                activeMs: 49_000,
                blockedMs: 0,
                durationShare: 0.75,
                isCriticalPath: false
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .verifiedPass,
                summary: "改 2 源码 · Vitest 42/42 通过",
                claimedCompleted: true,
                mutatedSourceFiles: 2,
                verifyPassCount: 42,
                verifyFailCount: 0
            )
        )

        let alertWorker = AgentTopologyNode(
            id: "node-worker-alert",
            parentId: "node-root",
            depth: 1,
            kind: .worker,
            sessionId: "sess-topo-alert",
            agentType: "antigravity",
            label: "更新审批钩子与超时回退",
            taskSnippet: nil,
            status: .failed,
            phase: .mutating,
            health: .alert,
            startedAt: nowMs - 24_000,
            endedAt: nowMs - 2_000,
            errorCount: 1,
            touchedFiles: [
                "/Users/dev/payments-api/src/hooks/gate.ts",
            ],
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: 22_000,
                activeMs: 22_000,
                blockedMs: 0,
                durationShare: 0.32,
                isCriticalPath: false
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .unverifiedClaim,
                summary: "改源码未跑测试",
                claimedCompleted: true,
                mutatedSourceFiles: 1,
                verifyPassCount: 0,
                verifyFailCount: 0
            ),
            remediationPrompt: "请补跑 npx vitest run tests/gate.test.ts 验证审批钩子改动"
        )

        let topology = AgentTopologyTree(
            waveId: "wave-topo-hero",
            rootNodeId: "node-root",
            nodes: [rootNode, runningWorker, doneWorker, alertWorker],
            summary: AgentTopologySummary(
                totalNodes: 4,
                maxDepth: 1,
                runningNodes: 1,
                stalledNodes: 0,
                discrepancyNodes: 1,
                criticalPathNodeIds: ["node-root", "node-worker-running"],
                criticalPathMs: 68_000
            )
        )

        let width: CGFloat = 620
        let height: CGFloat = 340

        let view = notchPresentationStage(width: width, height: height) {
            VStack(alignment: .leading, spacing: 0) {
                // 匹配真实灵动岛顶栏视觉层级
                HStack(spacing: 10) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(PulsePalette.amber)
                            .frame(width: 6, height: 6)
                        Text("payments-api")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(PulsePalette.primaryText)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        Capsule(style: .continuous)
                            .fill(Color.white.opacity(0.08))
                    )
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(Color.white.opacity(0.11), lineWidth: 1)
                    )

                    Text("infra-k8s")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(PulsePalette.metaText)

                    Spacer(minLength: 0)

                    Image(systemName: "chevron.up")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(PulsePalette.metaText)
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 10)

                WaveTopologyDrilldownView(
                    topology: topology,
                    waveIsRunning: true,
                    onBack: {}
                )
                .padding(14)
                .background(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(Color.white.opacity(0.03))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
                .padding(.horizontal, 14)
                .padding(.bottom, 14)
            }
            .environment(\.vigilDrawerVisible, false)
        }

        try renderToPng(
            view,
            size: CGSize(width: width + 56, height: height + 28),
            to: outputURL(filename: "notch-topology-tree.png")
        )
    }

    // MARK: - 3. settings-rules-workbench.png

    private func generateSettingsRulesWorkbench() throws {
        let (suiteName, defaults) = makeIsolatedDefaults()
        let store = makeConnectedStore(defaults: defaults)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let preset0 = BalancedGuardrailPack.rules[0]
        let preset1 = BalancedGuardrailPack.rules[1]

        let agentSources: [AgentSourceStatus] = [
            AgentSourceStatus(
                id: ManagedAgentSourceId.claudeCode.rawValue,
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 2,
                hookSupported: true,
                hookInstalled: true,
                hookConfigPath: "~/.claude/settings.json",
                harnessPackSupported: true,
                harnessPackInstalled: true,
                harnessPackPath: "~/.claude/CLAUDE.md"
            ),
            AgentSourceStatus(
                id: ManagedAgentSourceId.codex.rawValue,
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 1,
                hookSupported: true,
                hookInstalled: true,
                hookConfigPath: "~/.codex/hooks.json",
                harnessPackSupported: true,
                harnessPackInstalled: true,
                harnessPackPath: "~/.codex/AGENTS.md"
            ),
            AgentSourceStatus(
                id: ManagedAgentSourceId.antigravity.rawValue,
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 1,
                hookSupported: true,
                hookInstalled: true,
                hookConfigPath: "~/.gemini/antigravity/settings.json"
            ),
            AgentSourceStatus(
                id: ManagedAgentSourceId.pi.rawValue,
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true,
                hookConfigPath: "~/.pi/agent/extensions"
            ),
            AgentSourceStatus(
                id: ManagedAgentSourceId.copilot.rawValue,
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true,
                hookConfigPath: "~/.copilot/hooks.json"
            ),
        ]

        let auditSnapshot = ApprovalAuditSnapshot(
            records: [
                ApprovalAuditRecord(
                    id: "aud-1",
                    ts: 1_765_087_900_000,
                    agentType: "claude-code",
                    projectName: "payments-api",
                    cwd: "/Users/dev/payments-api",
                    toolName: "Bash",
                    command: "git push origin feature/checkout-v2:master",
                    headline: "非主干分支直接合入 master 需审批",
                    riskLevel: .high,
                    outcome: .policyConfirm,
                    matchedPattern: preset1.pattern,
                    ruleId: preset1.id
                ),
                ApprovalAuditRecord(
                    id: "aud-2",
                    ts: 1_765_087_500_000,
                    agentType: "codex",
                    projectName: "infra-k8s",
                    cwd: "/Users/dev/infra-k8s",
                    toolName: "Bash",
                    command: "git push --force origin staging",
                    headline: "强推远端分支被拦截",
                    riskLevel: .high,
                    outcome: .policyBlock,
                    matchedPattern: preset0.pattern,
                    ruleId: preset0.id
                ),
            ],
            activeRules: [],
            persistedRules: [
                PersistedCommandGuardSummary(
                    id: preset0.id,
                    scope: .global,
                    filePath: "/Users/dev/.agentpulse/rules.json",
                    pattern: preset0.pattern,
                    action: preset0.action,
                    reason: preset0.reason,
                    enabled: true,
                    hitCount: 3
                ),
                PersistedCommandGuardSummary(
                    id: preset1.id,
                    scope: .global,
                    filePath: "/Users/dev/.agentpulse/rules.json",
                    pattern: preset1.pattern,
                    action: preset1.action,
                    reason: preset1.reason,
                    enabled: true,
                    hitCount: 5
                ),
                PersistedCommandGuardSummary(
                    id: "no-git-commit-push",
                    scope: .repo,
                    filePath: "/Users/dev/payments-api/.agentpulse/rules.json",
                    projectName: "payments-api",
                    cwd: "/Users/dev/payments-api",
                    pattern: #"\bgit\s+(?:commit|push)\b"#,
                    action: "confirm",
                    reason: "仓库红线：严禁擅自 git commit / push，必须经人工确认",
                    enabled: true,
                    hitCount: 2
                ),
                PersistedCommandGuardSummary(
                    id: "guard-disk-mkfs-dd",
                    scope: .repo,
                    filePath: "/Users/dev/infra-k8s/.agentpulse/rules.json",
                    projectName: "infra-k8s",
                    cwd: "/Users/dev/infra-k8s",
                    pattern: #"\b(?:mkfs|dd\s+if=|wipefs)\b"#,
                    action: "deny",
                    reason: "禁止执行裸盘格式化或块设备覆写命令",
                    enabled: true,
                    hitCount: 1
                ),
            ],
            globalPolicyPath: "/Users/dev/.agentpulse/rules.json",
            ts: 1_765_087_900_000
        )

        store.applySnapshot(
            sessions: [],
            workspaces: [],
            agentSources: agentSources,
            approvalAudit: auditSnapshot
        )
        store.handle(
            .costAuditSnapshot(
                CostAuditSnapshot(
                    status: .ready,
                    days: 7,
                    updatedAt: 1_765_087_900_000,
                    totals: CostAuditTotals(
                        taskCount: 24,
                        sessionCount: 9,
                        subagentCallCount: 11,
                        burnInput: 360_000,
                        burnOutput: 84_000,
                        cacheRead: 8_460_000,
                        cacheWrite: 180_000,
                        subagentBurnTokens: 118_000,
                        estimatedWastedBurnTokens: 74_200,
                        wasteRatio: 0.167,
                        costUsd: 6.84
                    ),
                    byAgent: [],
                    behaviorInsights: [],
                    topTasks: [],
                    guardrailScorecard: EfficiencyGuardScorecard(
                        totalIntercepts: 14,
                        repeatLargeReadIntercepts: 5,
                        runawayCommandIntercepts: 4,
                        errorLoopBrakeIntercepts: 2,
                        coldCacheHandoffCount: 1,
                        savedReadBytes: 1_420_000,
                        estimatedSavedTokens: 168_400,
                        estimatedSavedMinutes: 26,
                        recentHits: [],
                        interactiveHangIntercepts: 2,
                        secretGuardIntercepts: 1,
                        worktreeClobberIntercepts: 0
                    )
                )
            )
        )

        let view = settingsPresentationStage(width: 940, height: 870, embedInScrollView: true) {
            SettingsView(
                store: store,
                accessibilityMonitor: AccessibilityTrustMonitor(),
                loginItemModel: LoginItemStatusModel(),
                initialTab: .rulesAndAudit
            )
        }

        try renderToPng(
            view,
            size: CGSize(width: 940 + 40, height: 870 + 40),
            to: outputURL(filename: "settings-rules-workbench.png")
        )
    }

    // MARK: - 4. settings-cost-audit.png

    private func generateSettingsCostAudit() throws {
        let (suiteName, defaults) = makeIsolatedDefaults()
        let store = makeConnectedStore(defaults: defaults)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let costSnapshot = CostAuditSnapshot(
            status: .ready,
            days: 7,
            updatedAt: nowMs,
            totals: CostAuditTotals(
                taskCount: 24,
                sessionCount: 9,
                subagentCallCount: 11,
                burnInput: 360_000,
                burnOutput: 84_000,
                cacheRead: 8_460_000,
                cacheWrite: 180_000,
                subagentBurnTokens: 118_000,
                estimatedWastedBurnTokens: 74_200,
                wasteRatio: 0.167,
                costUsd: 6.84
            ),
            byAgent: [
                CostAuditAgentRow(
                    agent: "claude-code",
                    taskCount: 13,
                    subagentCallCount: 7,
                    burnInput: 215_000,
                    burnOutput: 51_000,
                    cacheRead: 5_420_000,
                    cacheWrite: 112_000,
                    estimatedWastedBurnTokens: 42_600
                ),
                CostAuditAgentRow(
                    agent: "codex",
                    taskCount: 7,
                    subagentCallCount: 3,
                    burnInput: 96_000,
                    burnOutput: 22_000,
                    cacheRead: 2_110_000,
                    cacheWrite: 44_000,
                    estimatedWastedBurnTokens: 21_400
                ),
                CostAuditAgentRow(
                    agent: "antigravity",
                    taskCount: 4,
                    subagentCallCount: 1,
                    burnInput: 49_000,
                    burnOutput: 11_000,
                    cacheRead: 930_000,
                    cacheWrite: 24_000,
                    estimatedWastedBurnTokens: 10_200
                ),
            ],
            behaviorInsights: [
                BehaviorInsightCard(
                    id: "insight-snowball-1",
                    kind: "large_output_snowball",
                    severity: "high",
                    title: "大输出滚雪球放大",
                    evidence: "3 个任务单轮读入超 80 KB 测试日志，典型工具：Bash / read_file",
                    suggestion: "开启大输出裁剪与分段读取策略，避免整份日志直接进入后续全量缓存。",
                    affectedTaskCount: 3,
                    estimatedSaveableBurnTokens: 48_500,
                    actionKind: "enable_playbook",
                    recommendedPlaybookId: "output-budget-trim",
                    sampleTaskIds: ["task-payments-1"]
                ),
            ],
            topTasks: [
                TaskCostUnit(
                    taskId: "task-payments-1",
                    sessionId: "sess-p1",
                    agent: "claude-code",
                    projectKey: "/Users/dev/payments-api",
                    intentTitle: "实现订单幂等重试与限流单元测试",
                    startedAt: nowMs - 480_000,
                    endedAt: nowMs - 180_000,
                    durationMs: 300_000,
                    scale: "M",
                    mutatedFiles: ["src/checkout/retry.ts", "src/checkout/limiter.ts", "tests/checkout.test.ts"],
                    verifiedPass: true,
                    turnCount: 14,
                    mainBurnInput: 108_000,
                    mainBurnOutput: 24_500,
                    mainCacheRead: 2_980_000,
                    mainCacheWrite: 58_000,
                    totalBurnInput: 142_000,
                    totalBurnOutput: 31_200,
                    totalCacheRead: 3_620_000,
                    totalCacheWrite: 74_000,
                    costUsd: 2.94,
                    subagents: [
                        TaskSubagentNode(
                            id: "sub-p1",
                            sourceKind: "subagent",
                            agent: "claude-code",
                            model: "claude-sonnet-4-5",
                            turns: 4,
                            burnInput: 34_000,
                            burnOutput: 6_700,
                            cacheRead: 640_000,
                            cacheWrite: 16_000,
                            costUsd: 0.62,
                            exitCode: 0,
                            failed: false,
                            duplicateReadFiles: ["src/checkout/retry.ts"],
                            startedAt: nowMs - 390_000,
                            durationMs: 52_000
                        ),
                    ],
                    subagentBurnTokens: 40_700,
                    failedSubagentCount: 0,
                    duplicateReadCount: 1,
                    estimatedWastedBurnTokens: 32_400,
                    wasteRatio: 0.187,
                    findings: [
                        CostWasteFinding(
                            kind: "large_output_snowball",
                            severity: "high",
                            title: "单轮大输出引发缓存放大",
                            summary: "第 5 轮测试全量输出 92 KB，导致后续 6 轮缓存重放显著膨胀。",
                            wastedBurnTokens: 32_400,
                            amplifiedCacheTokens: 840_000,
                            evidenceTurnSeqs: [5, 6, 7],
                            highlightTool: "Bash",
                            highlightTarget: "tests/checkout.test.ts",
                            actionKind: "enable_playbook",
                            recommendedPlaybookId: "output-budget-trim",
                            habitTip: "测试命令附带 --reporter=dot 或只输出失败用例摘要。"
                        ),
                    ]
                ),
                TaskCostUnit(
                    taskId: "task-infra-2",
                    sessionId: "sess-i2",
                    agent: "codex",
                    projectKey: "/Users/dev/infra-k8s",
                    intentTitle: "排查生产集群 HPA 指标延迟与副本震荡",
                    startedAt: nowMs - 960_000,
                    endedAt: nowMs - 720_000,
                    durationMs: 240_000,
                    scale: "M",
                    mutatedFiles: ["k8s/prod/hpa.yaml", "helm/values-prod.yaml"],
                    verifiedPass: true,
                    turnCount: 9,
                    mainBurnInput: 76_000,
                    mainBurnOutput: 18_400,
                    mainCacheRead: 1_840_000,
                    mainCacheWrite: 38_000,
                    totalBurnInput: 96_000,
                    totalBurnOutput: 22_000,
                    totalCacheRead: 2_110_000,
                    totalCacheWrite: 44_000,
                    costUsd: 1.85,
                    subagents: [],
                    subagentBurnTokens: 0,
                    failedSubagentCount: 0,
                    duplicateReadCount: 2,
                    estimatedWastedBurnTokens: 21_400,
                    wasteRatio: 0.181
                ),
                TaskCostUnit(
                    taskId: "task-web-3",
                    sessionId: "sess-w3",
                    agent: "antigravity",
                    projectKey: "/Users/dev/web-console",
                    intentTitle: "重构结账页状态管理与无障碍键盘导航",
                    startedAt: nowMs - 1_500_000,
                    endedAt: nowMs - 1_310_000,
                    durationMs: 190_000,
                    scale: "S",
                    mutatedFiles: ["src/pages/Checkout.tsx", "src/hooks/useFocusTrap.ts"],
                    verifiedPass: true,
                    turnCount: 7,
                    mainBurnInput: 49_000,
                    mainBurnOutput: 11_000,
                    mainCacheRead: 930_000,
                    mainCacheWrite: 24_000,
                    totalBurnInput: 49_000,
                    totalBurnOutput: 11_000,
                    totalCacheRead: 930_000,
                    totalCacheWrite: 24_000,
                    costUsd: 0.92,
                    subagents: [],
                    subagentBurnTokens: 0,
                    failedSubagentCount: 0,
                    duplicateReadCount: 0,
                    estimatedWastedBurnTokens: 10_200,
                    wasteRatio: 0.170
                ),
            ],
            guardrailScorecard: EfficiencyGuardScorecard(
                totalIntercepts: 14,
                repeatLargeReadIntercepts: 5,
                runawayCommandIntercepts: 4,
                errorLoopBrakeIntercepts: 2,
                coldCacheHandoffCount: 1,
                savedReadBytes: 1_420_000,
                estimatedSavedTokens: 168_400,
                estimatedSavedMinutes: 26,
                recentHits: [
                    EfficiencyGuardHitItem(
                        hitId: "hit-1",
                        timestamp: nowMs - 900_000,
                        agent: "claude-code",
                        projectKey: "/Users/dev/payments-api",
                        ruleId: "repeat-large-read",
                        targetLabel: "tests/checkout.log",
                        actionLabel: "裁剪重复大日志",
                        savedBytes: 420_000,
                        estimatedSavedTokens: 64_200
                    ),
                    EfficiencyGuardHitItem(
                        hitId: "hit-2",
                        timestamp: nowMs - 2_700_000,
                        agent: "codex",
                        projectKey: "/Users/dev/infra-k8s",
                        ruleId: "interactive-hang",
                        targetLabel: "vitest --watch",
                        actionLabel: "拦截常驻挂死",
                        savedBytes: nil,
                        estimatedSavedTokens: 38_000
                    ),
                ],
                interactiveHangIntercepts: 2,
                secretGuardIntercepts: 1,
                worktreeClobberIntercepts: 0
            )
        )

        store.handle(.costAuditSnapshot(costSnapshot))
        store.handle(
            .contextAblationSnapshot(
                requestId: nil,
                ok: true,
                snapshot: ContextAblationSnapshot(
                    scannedAt: nowMs - 1_200_000,
                    windowDays: 30,
                    scannedSessionsCount: 48,
                    totalAssets: 19,
                    totalAlwaysInPromptTokens: 18_400,
                    zombieCount: 4,
                    zombieEstimatedTokens: 6_200,
                    mechanicalCandidateCount: 2,
                    archivedCount: 1,
                    items: [],
                    ablationPrompt: ""
                ),
                error: nil,
                ts: nowMs
            )
        )

        let view = settingsPresentationStage(width: 940, height: 610, embedInScrollView: true) {
            SettingsView(
                store: store,
                accessibilityMonitor: AccessibilityTrustMonitor(),
                loginItemModel: LoginItemStatusModel(),
                initialTab: .savingsAndCleanup,
                initialWorkshopSubtab: .costAndHygiene
            )
        }

        try renderToPng(
            view,
            size: CGSize(width: 940 + 40, height: 610 + 40),
            to: outputURL(filename: "settings-cost-audit.png")
        )
    }

    // MARK: - 5. settings-experience-assets.png

    private func generateSettingsExperienceAssets() throws {
        let (suiteName, defaults) = makeIsolatedDefaults()
        let store = makeConnectedStore(defaults: defaults)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let nowMs = Date().timeIntervalSince1970 * 1000.0

        let cand1DraftJson = """
        {
          "kind": "commandGuard",
          "rule": {
            "id": "guard-non-master-merge",
            "action": "confirm",
            "pattern": "\\\\bgit\\\\s+push\\\\b[^\\\\n]*\\\\s+(?!master:)[^\\\\s:]+:(?:origin/)?(?:master|main)\\\\b",
            "reason": "来自灵动岛 3 次实时拦截纠偏 · 命中 feature/checkout-v2、dev 等分支"
          },
          "examples": {
            "blocked": "git push origin feature/checkout-v2:master",
            "allowed": "git push origin feature/checkout-v2"
          }
        }
        """

        let cand1 = AssetCandidate(
            id: "cand-live-merge-guard",
            fingerprint: "fp-live-merge-guard",
            source: .liveCorrection,
            tier: .repoRule,
            exportKind: .l3Hook,
            scope: "project",
            projectName: "payments-api",
            projectCwd: "/Users/dev/payments-api",
            categoryLabel: "命令拦截门禁",
            title: "禁止非 master 分支直接合入主干",
            draftContent: cand1DraftJson,
            targetPath: "/Users/dev/payments-api/.agentpulse/rules.json",
            displayTargetPath: ".agentpulse/rules.json",
            writeMode: .create,
            previewDiff: "",
            canWrite: true,
            hitCount: 3,
            distinctSessionCount: 2,
            totalFollowupTokens: 4_200,
            confidence: 0.94,
            latestAt: nowMs - 600_000,
            evidences: [
                AssetEvidenceSnippet(
                    id: "ev-1",
                    timestamp: nowMs - 1_800_000,
                    quote: "来自灵动岛 3 次实时拦截纠偏 · 命中 feature/checkout-v2、dev 等分支，合入 master 前必须经人工审批放行"
                ),
            ]
        )

        let cand2 = AssetCandidate(
            id: "cand-skill-macos-signing",
            fingerprint: "fp-skill-macos-signing",
            source: .minedSignal,
            tier: .globalStage,
            exportKind: .l2Skill,
            scope: "global",
            projectName: "全局通用",
            categoryLabel: "可执行脚本",
            title: "macOS 签名锚定固定证书（防 TCC 权限反复重置）",
            draftContent: "#!/usr/bin/env bash\n# 跨 4 次会话重复排查总结 · 避免 ad-hoc 导致辅助功能失效\nmcak dev --verify-no-cdhash",
            targetPath: "~/.agents/skills/macos-signing/SKILL.md",
            displayTargetPath: ".agents/skills/macos-signing/SKILL.md",
            writeMode: .create,
            previewDiff: "跨 4 次会话重复排查总结 · 避免 ad-hoc 导致辅助功能失效",
            canWrite: true,
            hitCount: 4,
            distinctSessionCount: 4,
            totalFollowupTokens: 9_600,
            confidence: 0.91,
            latestAt: nowMs - 3_600_000,
            evidences: [
                AssetEvidenceSnippet(
                    id: "ev-2",
                    timestamp: nowMs - 3_600_000,
                    quote: "跨 4 次会话重复排查总结 · 避免 ad-hoc 导致辅助功能失效"
                ),
            ]
        )

        let cand3 = AssetCandidate(
            id: "cand-rule-node-sqlite",
            fingerprint: "fp-rule-node-sqlite",
            source: .verdictCluster,
            tier: .globalStage,
            exportKind: .l1Rule,
            scope: "project",
            projectName: "infra-k8s",
            projectCwd: "/Users/dev/infra-k8s",
            categoryLabel: "团队规范",
            title: "Node 22.5+ 内置 node:sqlite 零 C++ 依赖规范",
            draftContent: "- 3 个仓库高频复用约束 · 写入 AGENTS.md / CLAUDE.md 后全 Agent 自动遵循（优先使用内置 node:sqlite）",
            targetPath: "/Users/dev/infra-k8s/AGENTS.md",
            displayTargetPath: "AGENTS.md",
            writeMode: .append,
            previewDiff: "+ - 3 个仓库高频复用约束 · 写入 AGENTS.md / CLAUDE.md 后全 Agent 自动遵循",
            canWrite: true,
            hitCount: 3,
            distinctSessionCount: 3,
            totalFollowupTokens: 6_100,
            confidence: 0.88,
            latestAt: nowMs - 7_200_000,
            evidences: [
                AssetEvidenceSnippet(
                    id: "ev-3",
                    timestamp: nowMs - 7_200_000,
                    quote: "3 个仓库高频复用约束 · 写入 AGENTS.md / CLAUDE.md 后全 Agent 自动遵循"
                ),
            ]
        )

        store.applyAssetCandidatesUpdate([cand1, cand2, cand3])

        let navigation = SettingsNavigationModel(
            initialTab: .savingsAndCleanup,
            initialWorkshopSubtab: .rulesAndCleanup
        )
        navigation.stageRulesCleanupFilter(.pendingReview)

        let view = settingsPresentationStage(width: 940, height: 730, embedInScrollView: true) {
            SettingsView(
                store: store,
                accessibilityMonitor: AccessibilityTrustMonitor(),
                loginItemModel: LoginItemStatusModel(),
                navigation: navigation
            )
        }

        try renderToPng(
            view,
            size: CGSize(width: 940 + 40, height: 730 + 40),
            to: outputURL(filename: "settings-experience-assets.png")
        )
    }
}
