import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class DistillationV2LiveStripTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        SettingsNavigationModel.requestPendingWorkshopSubtab(nil)
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "DistillationV2LiveStripTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private final class SentMessageRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [IpcClientMessage] = []

        func append(_ message: IpcClientMessage) {
            lock.lock()
            messages.append(message)
            lock.unlock()
        }

        func snapshot() -> [IpcClientMessage] {
            lock.lock()
            defer { lock.unlock() }
            return messages
        }
    }

    private func makeStore() -> (store: PulseStore, recorder: SentMessageRecorder) {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-v2-ui-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        store.setConnectedRunningForTesting(true)
        return (store, recorder)
    }

    private func makeWave(
        id: String,
        isRunning: Bool = true,
        workers: [WaveWorkerSummary] = [],
        deliveryReceipt: DeliveryReceipt? = nil,
        silentRisk: SilentRiskReport? = nil,
        activeGuardrail: GuardrailAlert? = nil
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: .singleTurn,
            title: "实现实时沉淀微条与角标",
            summary: "正在调整灵动岛视图与单测",
            decisionNote: nil,
            userPrompt: "请完成实时沉淀微条和离线新货角标",
            agentTypes: ["claude-code"],
            orchestratorAgentType: nil,
            startedAt: 1_760_000_000_000,
            endedAt: isRunning ? nil : 1_760_000_020_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .runtimeProbed,
            actionCount: 2,
            mutationCount: 1,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: ["macos/Sources/AgentPulseNotch/Views/WaveCardView.swift"],
            inspectedFiles: [],
            primarySessionId: "sess-\(id)",
            primaryTurnId: nil,
            turnNumber: 1,
            dominantPhase: .mutating,
            microSteps: [],
            cacheHit: nil,
            workers: workers,
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: deliveryReceipt,
            activeGuardrail: activeGuardrail,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: nil,
            silentRisk: silentRisk,
            executionSurface: .interactive,
            pendingHeadlessSteering: nil,
            steeringCapabilities: nil
        )
    }

    private func makeWorkspace(
        id: String = "ws-agentbuild",
        projectName: String = "agentBuild",
        cwd: String = "/Users/dev/agentBuild",
        waves: [WorkWave]
    ) -> WorkspaceSummary {
        WorkspaceSummary(
            id: id,
            projectName: projectName,
            cwd: cwd,
            agentTypes: ["claude-code"],
            primarySessionId: waves.first?.primarySessionId ?? "sess-1",
            isBusy: waves.contains(where: \.isRunning),
            activeWorkerCount: waves.filter(\.isRunning).count,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_760_000_020_000,
            headline: "实时沉淀联调",
            waves: waves
        )
    }

    private func makeLivePrompt(
        promptId: String = "live:cand-1",
        targetLayer: String = "L3",
        projectName: String = "agentBuild",
        projectKey: String? = "/Users/dev/agentBuild"
    ) -> LiveDistillPrompt {
        LiveDistillPrompt(
            promptId: promptId,
            atomId: "atom-1",
            detectorId: "approval_reject_exact",
            projectName: projectName,
            targetLayer: targetLayer,
            headline: "发现高确定性规则信号：禁止强推主分支",
            actionLabel: targetLayer == "L3" ? "生成 L3 拦截门禁" : "生成 L1 行为规范",
            createdAt: 1_760_000_010_000,
            draftTitle: targetLayer == "L3" ? "禁止 git push --force" : "改动后必须运行 swift test",
            draftFingerprint: "fp-\(promptId)",
            draftScope: "project",
            draftProjectKey: projectKey,
            draft: LiveDistillPromptDraft(
                title: targetLayer == "L3" ? "禁止 git push --force" : "改动后必须运行 swift test",
                fingerprint: "fp-\(promptId)",
                targetLayer: targetLayer,
                scope: "project",
                projectKey: projectKey,
                projectName: projectName,
                draftContent: "rule"
            )
        )
    }

    // MARK: - 1. DrawerHeaderView 离线高置信角标离屏渲染

    func testDrawerHeaderViewRendersWithZeroAndNonZeroUnreadCounts() throws {
        let (store, _) = makeStore()
        let wave = makeWave(id: "w-header")
        let workspace = makeWorkspace(waves: [wave])
        store.applySnapshot(sessions: [], workspaces: [workspace])

        store.applyAssetCandidatesUpdate([], unreadCandidateCount: 0)
        XCTAssertEqual(store.unreadDistillCandidateCount, 0)

        let zeroHeader = DrawerHeaderView(store: store, onCollapse: {})
            .frame(width: 610, height: 36)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let zeroRenderer = ImageRenderer(content: zeroHeader)
        zeroRenderer.scale = 2.0
        let zeroImage = try XCTUnwrap(zeroRenderer.cgImage, "unreadDistillCandidateCount == 0 时 DrawerHeaderView 应正常渲染")
        XCTAssertEqual(zeroImage.width, 610 * 2)
        XCTAssertEqual(zeroImage.height, 36 * 2)

        store.applyAssetCandidatesUpdate([], unreadCandidateCount: 5)
        XCTAssertEqual(store.unreadDistillCandidateCount, 5)

        let badgeHeader = DrawerHeaderView(store: store, onCollapse: {})
            .frame(width: 610, height: 36)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let badgeRenderer = ImageRenderer(content: badgeHeader)
        badgeRenderer.scale = 2.0
        let badgeImage = try XCTUnwrap(badgeRenderer.cgImage, "unreadDistillCandidateCount == 5 时 DrawerHeaderView 应正常渲染")
        XCTAssertEqual(badgeImage.width, 610 * 2)
        XCTAssertEqual(badgeImage.height, 36 * 2)
    }

    // MARK: - 2. WaveCard 实时沉淀微条门禁、去重与离屏渲染

    func testWaveCardLiveDistillPromptGatingAndOffscreenRendering() throws {
        let (store, recorder) = makeStore()
        let latestWave = makeWave(id: "w-latest", isRunning: true)
        let historicalWave = makeWave(id: "w-history", isRunning: false)
        let workspace = makeWorkspace(waves: [latestWave, historicalWave])
        store.applySnapshot(sessions: [], workspaces: [workspace])

        let l3Prompt = makeLivePrompt(promptId: "live:l3", targetLayer: "L3")
        store.applyAssetCandidatesUpdate(
            [],
            distillPolicy: DistillPolicyConfig(liveStripEnabled: true),
            liveDistillPrompts: [l3Prompt],
            unreadCandidateCount: 2
        )

        // 最新波次匹配到微条，历史波次绝不重复贴出
        XCTAssertEqual(WaveCard.liveDistillPrompt(for: latestWave, in: store, isFocusCard: true)?.promptId, "live:l3")
        XCTAssertNil(WaveCard.liveDistillPrompt(for: historicalWave, in: store, isFocusCard: false))

        // 离屏渲染 L3 门禁微条卡片
        let l3Card = WaveCard(store: store, wave: latestWave, isFocusCard: true)
            .frame(width: 574)
            .padding(12)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let l3Renderer = ImageRenderer(content: l3Card)
        l3Renderer.scale = 2.0
        let l3Image = try XCTUnwrap(l3Renderer.cgImage, "存在 L3 liveDistillPrompts 时 WaveCard 应能离屏渲染")
        XCTAssertGreaterThan(l3Image.width, 0)
        XCTAssertGreaterThan(l3Image.height, 0)

        // liveStripEnabled == false 时不匹配实时微条
        store.applyAssetCandidatesUpdate(
            [],
            distillPolicy: DistillPolicyConfig(liveStripEnabled: false),
            liveDistillPrompts: [l3Prompt],
            unreadCandidateCount: 2
        )
        XCTAssertNil(WaveCard.liveDistillPrompt(for: latestWave, in: store, isFocusCard: true))

        // 恢复 liveStripEnabled == true，验证高危审批阻塞态抑制微条
        store.applyAssetCandidatesUpdate(
            [],
            distillPolicy: DistillPolicyConfig(liveStripEnabled: true),
            liveDistillPrompts: [l3Prompt],
            unreadCandidateCount: 2
        )
        let highRiskRequest = InteractionRequest(
            requestId: "req-high-1",
            kind: .permission,
            agentType: "claude-code",
            sessionId: latestWave.primarySessionId,
            cwd: workspace.cwd,
            projectName: workspace.projectName,
            toolName: "Bash",
            createdAt: 1_760_000_011_000,
            expiresAt: Date().timeIntervalSince1970 * 1000 + 60_000,
            command: "rm -rf /tmp/build",
            brief: ApprovalDecisionBrief(riskLevel: .high, headline: "高危删除命令")
        )
        store.pendingInteractions = [highRiskRequest]
        XCTAssertNil(WaveCard.liveDistillPrompt(for: latestWave, in: store, isFocusCard: true))

        // 清除审批阻塞后恢复，点击动作乐观消失并发送 IPC
        store.pendingInteractions = []
        XCTAssertEqual(WaveCard.liveDistillPrompt(for: latestWave, in: store, isFocusCard: true)?.promptId, "live:l3")
        store.respondToLiveDistillPrompt(promptId: "live:l3", action: "dismiss", dismissReason: .oneOff)
        XCTAssertNil(WaveCard.liveDistillPrompt(for: latestWave, in: store, isFocusCard: true))
        let lastSent = recorder.snapshot().last
        guard case let .liveDistillAction(promptId, action, dismissReason) = lastSent else {
            return XCTFail("Expected .liveDistillAction message")
        }
        XCTAssertEqual(promptId, "live:l3")
        XCTAssertEqual(action, "dismiss")
        XCTAssertEqual(dismissReason, .oneOff)
    }

    // MARK: - 3. SettingsView 左侧主导航角标离屏渲染

    func testSettingsViewSidebarBadgeRendersWithUnreadCountThree() throws {
        let (store, _) = makeStore()
        store.applyAssetCandidatesUpdate([], unreadCandidateCount: 3)
        XCTAssertEqual(store.unreadDistillCandidateCount, 3)

        let settingsView = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            initialTab: .islandScreen
        )
        .frame(width: 900, height: 640)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: settingsView)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "unreadDistillCandidateCount == 3 时 SettingsView 侧栏角标应能离屏渲染")
        XCTAssertEqual(cgImage.width, 900 * 2)
        XCTAssertEqual(cgImage.height, 640 * 2)
    }

    // MARK: - 4. macOS 26 渲染红线源码静态扫描

    func testModifiedViewsDoNotContainForbiddenMacOS26Modifiers() throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let relativePaths = [
            "Sources/AgentPulseNotch/Views/WaveCardView.swift",
            "Sources/AgentPulseNotch/Views/DrawerHeaderView.swift",
            "Sources/AgentPulseNotch/Views/Settings/SettingsView.swift",
        ]
        let forbidden = [
            ".blur(",
            ".compositingGroup(",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
        ]

        for relativePath in relativePaths {
            let fileURL = packageRoot.appendingPathComponent(relativePath)
            let content = try String(contentsOf: fileURL, encoding: .utf8)
            let codeBody = content
                .components(separatedBy: .newlines)
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")
            for token in forbidden {
                XCTAssertFalse(
                    codeBody.contains(token),
                    "\(relativePath) 不得包含 macOS 26 禁用修饰符 \(token)"
                )
            }
        }
    }

    // MARK: - 5. 触点 ② & ③：复制纠偏埋点与波次回退原因透传

    func testCopySteeringReportsLiveCorrectionWithWorkspaceAndReason() throws {
        let (store, recorder) = makeStore()
        defer { store.setConnectedRunningForTesting(false) }

        let wave = makeWave(id: "w-copy-steer", isRunning: false)
        let workspace = makeWorkspace(
            id: "ws-copy",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            waves: [wave]
        )
        store.applySnapshot(sessions: [], workspaces: [workspace])

        let promptText = "请先运行 swift test 验证通过再修改下一个文件"
        WaveCard.recordCopySteering(
            for: wave,
            in: store,
            workspaceCwd: workspace.cwd,
            workspaceProjectName: workspace.projectName,
            prompt: promptText
        )

        let lastMsg = try XCTUnwrap(recorder.snapshot().last)
        guard case let .recordLiveCorrection(kind, agent, cwd, projectName, title, _, _, reason, sessionId) = lastMsg else {
            return XCTFail("Expected .recordLiveCorrection")
        }
        XCTAssertEqual(kind, "copy_steering")
        XCTAssertEqual(agent, "claude-code")
        XCTAssertEqual(cwd, "/Users/dev/agentBuild")
        XCTAssertEqual(projectName, "agentBuild")
        XCTAssertEqual(title, "实现实时沉淀微条与角标")
        XCTAssertEqual(reason, promptText)
        XCTAssertEqual(sessionId, "sess-w-copy-steer")
    }

    func testRollbackReasonExtractionAndForwardingToRollbackWaveCheckpoint() throws {
        let (store, recorder) = makeStore()
        defer { store.setConnectedRunningForTesting(false) }

        let failingWave = makeWave(
            id: "w-failing",
            isRunning: false,
            deliveryReceipt: DeliveryReceipt(
                verdict: "failing_exit",
                summary: "改动 2 个文件，swift test 验证失败 (exit 1)",
                mutatedSourceFiles: 2
            )
        )
        let workspace = makeWorkspace(waves: [failingWave])
        store.applySnapshot(sessions: [], workspaces: [workspace])

        let failingReason = WaveCard.rollbackReason(for: failingWave)
        XCTAssertEqual(failingReason, "改动 2 个文件，swift test 验证失败 (exit 1)")

        store.rollbackWaveCheckpoint(
            cwd: workspace.cwd,
            waveId: failingWave.id,
            checkpointId: "cp-fail-1",
            filePaths: nil,
            reason: failingReason
        )
        let lastMsg = try XCTUnwrap(recorder.snapshot().last)
        guard case let .rollbackWaveCheckpoint(_, cwd, waveId, checkpointId, filePaths, reason) = lastMsg else {
            return XCTFail("Expected .rollbackWaveCheckpoint")
        }
        XCTAssertEqual(cwd, "/Users/dev/agentBuild")
        XCTAssertEqual(waveId, "w-failing")
        XCTAssertEqual(checkpointId, "cp-fail-1")
        XCTAssertNil(filePaths)
        XCTAssertEqual(reason, "改动 2 个文件，swift test 验证失败 (exit 1)")

        let silentRiskWave = makeWave(
            id: "w-risk",
            isRunning: false,
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "已验证通过",
                mutatedSourceFiles: 1
            ),
            silentRisk: SilentRiskReport(
                findings: [
                    SilentRiskFinding(
                        code: "missing_guard",
                        severity: "high",
                        filePath: "Sources/A.swift",
                        line: 12,
                        label: "边界校验缺失",
                        detail: "未校验空数组输入"
                    )
                ],
                highCount: 1,
                mediumCount: 0,
                focusReviewFiles: ["Sources/A.swift"],
                summary: ""
            )
        )
        XCTAssertEqual(WaveCard.rollbackReason(for: silentRiskWave), "边界校验缺失：未校验空数组输入")

        let cleanWave = makeWave(
            id: "w-clean",
            isRunning: false,
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "已验证通过",
                mutatedSourceFiles: 1
            )
        )
        XCTAssertNil(WaveCard.rollbackReason(for: cleanWave))
    }

    // MARK: - 6. StageSpotlightCanvas 月白追光灯动画插值与离屏光学渲染

    func testStageSpotlightCanvasRendersSettledAndSweepingFrames() throws {
        var canvas = StageSpotlightCanvas(
            lampX: 120,
            floorX: 120,
            floorWidth: 72,
            sweepPulse: 0.0
        )
        var data = canvas.animatableData
        data.first.first = 180
        data.first.second = 250
        data.second.first = 88
        data.second.second = 0.85
        canvas.animatableData = data

        XCTAssertEqual(canvas.lampX, 180, accuracy: 0.001)
        XCTAssertEqual(canvas.floorX, 250, accuracy: 0.001)
        XCTAssertEqual(canvas.floorWidth, 88, accuracy: 0.001)
        XCTAssertEqual(canvas.sweepPulse, 0.85, accuracy: 0.001)

        let preview = VStack(spacing: 16) {
            spotlightSampleRow(
                label: "首项 agentBuild（方案 A 同材暗曜石微边：0.065 底 + 0.11 细边，与卡片同源）",
                selectedIndex: 0,
                lampX: 46,
                floorX: 46,
                floorWidth: 92,
                sweepPulse: 0.0,
                showMockCard: true
            )
            spotlightSampleRow(
                label: "中间 Tab（exp-strategy-dashboard 哑光滑块）",
                selectedIndex: 1,
                lampX: 174,
                floorX: 174,
                floorWidth: 160,
                sweepPulse: 0.0,
                showMockCard: false
            )
            spotlightSampleRow(
                label: "最右 Tab（tab-group-search 哑光滑块）",
                selectedIndex: 2,
                lampX: 322,
                floorX: 322,
                floorWidth: 126,
                sweepPulse: 0.0,
                showMockCard: false
            )
        }
        .padding(18)
        .frame(width: 610)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: preview)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "StageSpotlightCanvas 样张应成功渲染")
        XCTAssertEqual(cgImage.width, 610 * 2)
        XCTAssertGreaterThan(cgImage.height, 200)

        if let outPath = ProcessInfo.processInfo.environment["VIGIL_SPOTLIGHT_PREVIEW_OUT"],
           !outPath.isEmpty {
            let outURL = URL(fileURLWithPath: outPath)
            try FileManager.default.createDirectory(
                at: outURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            let bitmap = NSBitmapImageRep(cgImage: cgImage)
            let pngData = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try pngData.write(to: outURL)
        }
    }

    @ViewBuilder
    private func spotlightSampleRow(
        label: String,
        selectedIndex: Int,
        lampX: CGFloat,
        floorX: CGFloat,
        floorWidth: CGFloat,
        sweepPulse: Double,
        showMockCard: Bool
    ) -> some View {
        let tabs: [(title: String, dot: Color, glowing: Bool)] = [
            ("agentBuild", PulsePalette.emerald, true),
            ("exp-strategy-dashboard", Color.white.opacity(0.28), false),
            ("tab-group-search", Color.white.opacity(0.28), false),
        ]
        VStack(alignment: .leading, spacing: 0) {
            Text(label)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(Color.white.opacity(0.32))
                .padding(.bottom, 8)
            ZStack(alignment: .leading) {
                StageSpotlightCanvas(
                    lampX: lampX,
                    floorX: floorX,
                    floorWidth: floorWidth,
                    sweepPulse: sweepPulse
                )
                .frame(maxWidth: .infinity)
                .frame(height: 28)
                .clipped()

                HStack(alignment: .center, spacing: 0) {
                    HStack(spacing: 4) {
                        ForEach(Array(tabs.enumerated()), id: \.offset) { index, tab in
                            let isSelected = index == selectedIndex
                            HStack(spacing: 6) {
                                ZStack {
                                    if tab.glowing {
                                        Circle()
                                            .fill(tab.dot.opacity(0.20))
                                            .frame(width: 7, height: 7)
                                    }
                                    Circle()
                                        .fill(tab.dot)
                                        .frame(width: 5, height: 5)
                                }
                                .frame(width: 7, height: 7)
                                Text(tab.title)
                                    .font(isSelected ? NotchTypography.tabSelected : NotchTypography.tabIdle)
                                    .foregroundStyle(isSelected ? PulsePalette.primaryText : Color.white.opacity(0.50))
                            }
                            .padding(.horizontal, 8)
                            .frame(height: 24)
                        }
                    }
                    Spacer(minLength: 8)
                    HStack(spacing: 4) {
                        Image(systemName: "eraser")
                            .font(.system(size: 10, weight: .medium))
                        Text("清已结束")
                            .font(NotchTypography.rowSecondary)
                    }
                    .foregroundStyle(Color.white.opacity(0.48))
                    .padding(.horizontal, 8)
                    .frame(height: 24)
                    .padding(.trailing, 8)
                    Rectangle()
                        .fill(Color.white.opacity(0.10))
                        .frame(width: 1, height: 12)
                        .padding(.trailing, 8)
                    Image(systemName: "chevron.up")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.52))
                        .frame(width: 24, height: 24)
                }
                .frame(height: 28, alignment: .center)
            }
            .frame(height: 28)

            if showMockCard {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(PulsePalette.cardFill)
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(PulsePalette.hairline, lineWidth: 1)
                    )
                    .frame(height: 44)
                    .overlay(alignment: .leading) {
                        Text("焦点任务卡顶部（纯平哑光滑块，零高光、零多余分割线）")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Color.white.opacity(0.45))
                            .padding(.horizontal, 14)
                    }
                    .padding(.top, 8)
            }
        }
    }
}
