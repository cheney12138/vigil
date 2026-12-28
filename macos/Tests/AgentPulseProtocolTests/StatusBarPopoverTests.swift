import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class StatusBarPopoverTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeIsolatedStore(connected: Bool = true) -> PulseStore {
        let suiteName = "StatusBarPopoverTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-statusbar-\(UUID().uuidString).sock")
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.setConnectedRunningForTesting(connected)
        return store
    }

    private func makeCandidate(id: String = "cand-1") -> AssetCandidate {
        AssetCandidate(
            id: id,
            fingerprint: "fp-\(id)",
            projectName: "Vigil",
            title: "禁止在 View 中直接执行耗时同步 IO",
            draftContent: "不要在主线程执行同步磁盘扫描。",
            targetPath: "/tmp/AGENTS.md",
            displayTargetPath: "AGENTS.md"
        )
    }

    private func makeLegacyFinding(id: String = "legacy-1") -> LegacyAssetAuditFinding {
        LegacyAssetAuditFinding(
            assetId: id,
            title: "过宽泛历史规则",
            targetLayer: "L1",
            severity: "warn",
            code: "overbroad_match",
            reason: "命中范围过宽"
        )
    }

    private func makeInteraction(id: String = "req-1", expired: Bool = false) -> InteractionRequest {
        let nowMs = Date().timeIntervalSince1970 * 1000
        return InteractionRequest(
            requestId: id,
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-1",
            cwd: "/tmp/vigil",
            projectName: "Vigil",
            toolName: "Bash",
            createdAt: nowMs - 10_000,
            expiresAt: expired ? (nowMs - 1_000) : (nowMs + 60_000),
            command: "swift test"
        )
    }

    private func makeWorkspace(
        id: String,
        isBusy: Bool,
        hasRedAlert: Bool
    ) throws -> WorkspaceSummary {
        let json = """
        {
          "id": "\(id)",
          "projectName": "Vigil",
          "cwd": "/tmp/vigil",
          "agentTypes": ["claude"],
          "primarySessionId": "sess-\(id)",
          "isBusy": \(isBusy),
          "activeWorkerCount": \(isBusy ? 1 : 0),
          "totalSessionCount": 1,
          "health": "\(hasRedAlert ? "critical" : "healthy")",
          "lastActivityAt": 1759260000000,
          "headline": "测试项目",
          "waves": [
            {
              "id": "wave-\(id)",
              "mode": "single_turn",
              "title": "重构菜单栏",
              "summary": "处理中",
              "userPrompt": "重构菜单栏",
              "agentTypes": ["claude"],
              "startedAt": 1759260000000,
              "isRunning": \(isBusy),
              "runningWorkerCount": \(isBusy ? 1 : 0),
              "totalWorkerCount": 1,
              "health": "\(hasRedAlert ? "critical" : "healthy")",
              "evidenceLevel": "runtime_probed",
              "actionCount": 1,
              "mutationCount": 0,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "workers": [],
              "activeGuardrail": \(hasRedAlert ? "{\"code\":\"file_conflict\",\"severity\":\"red\",\"proactiveBanner\":true,\"reason\":\"多助手修改同一文件\",\"steeringPrompt\":\"请协调\"}" : "null")
            }
          ]
        }
        """
        return try JSONDecoder().decode(WorkspaceSummary.self, from: Data(json.utf8))
    }

    // MARK: - Live Banner Priority Tests (2-Tier Critical Override Contract)

    func testResolveLiveBannerPriority1Disconnected() throws {
        let store = makeIsolatedStore(connected: false)
        store.pendingInteractions = [makeInteraction()]
        store.assetCandidates = [makeCandidate()]

        let banner = try XCTUnwrap(StatusBarPopoverView.resolveLiveBanner(for: store))
        XCTAssertEqual(banner.title, "后台服务未连接")
        XCTAssertEqual(banner.actionLabel, "启动服务")
        XCTAssertEqual(banner.tone, .critical)
        XCTAssertEqual(banner.action, .startDaemon)
    }

    func testResolveLiveBannerPriority2PendingInteractionOverridesLowerTiers() throws {
        let store = makeIsolatedStore(connected: true)
        store.pendingInteractions = [
            makeInteraction(id: "req-expired", expired: true),
            makeInteraction(id: "req-active-1", expired: false),
            makeInteraction(id: "req-active-2", expired: false),
        ]
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [makeCandidate()],
            lastDecision: nil,
            rejectedCandidates: nil,
            distillPolicy: nil,
            migrationNotice: nil,
            legacyAuditFindings: [makeLegacyFinding()],
            idleBudgetStatus: nil,
            liveDistillPrompts: nil,
            unreadCandidateCount: 3,
            ts: 1_759_260_000_000
        ))

        let banner = try XCTUnwrap(StatusBarPopoverView.resolveLiveBanner(for: store))
        XCTAssertEqual(banner.title, "有 2 项审批待确认")
        XCTAssertEqual(banner.actionLabel, "去处理 ↗")
        XCTAssertEqual(banner.tone, .warning)
        XCTAssertEqual(banner.action, .expandNotch)
    }

    func testResolveLiveBannerReturnsNilWhenConnectedAndNoPendingInteractions() throws {
        let store = makeIsolatedStore(connected: true)
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [makeCandidate(id: "c1"), makeCandidate(id: "c2")],
            lastDecision: nil,
            rejectedCandidates: nil,
            distillPolicy: nil,
            migrationNotice: nil,
            legacyAuditFindings: [makeLegacyFinding()],
            idleBudgetStatus: nil,
            liveDistillPrompts: nil,
            unreadCandidateCount: 2,
            ts: 1_759_260_000_000
        ))
        store.workspaces = [
            try makeWorkspace(id: "ws-red", isBusy: true, hasRedAlert: true),
        ]
        store.handle(.agentSourcesUpdate(
            agentSources: [
                AgentSourceStatus(
                    id: "claude-code",
                    monitoringEnabled: true,
                    detectedOnDisk: true,
                    activeSessionCount: 1,
                    hookSupported: true,
                    hookInstalled: false
                ),
            ],
            lastResult: nil,
            ts: 1_759_260_000_000
        ))
        store.handle(.contextAblationSnapshot(
            requestId: "r-zombie",
            ok: true,
            snapshot: ContextAblationSnapshot(
                zombieCount: 4,
                zombieEstimatedTokens: 8_000,
                mechanicalCandidateCount: 3
            ),
            error: nil,
            ts: 1_759_260_000_000
        ))

        XCTAssertNil(
            StatusBarPopoverView.resolveLiveBanner(for: store),
            "已连接且无待审批交互时，顶栏应回落为 Vigil 系统资源监控卡"
        )
    }

    // MARK: - Offscreen ImageRenderer Tests

    func testStatusBarPopoverViewOffscreenRenderCollapsedAndExpanded() {
        let store = makeIsolatedStore(connected: true)
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [makeCandidate()],
            lastDecision: nil,
            rejectedCandidates: nil,
            distillPolicy: nil,
            migrationNotice: nil,
            legacyAuditFindings: [],
            idleBudgetStatus: nil,
            liveDistillPrompts: nil,
            unreadCandidateCount: 1,
            ts: 1_759_260_000_000
        ))

        let collapsedView = StatusBarPopoverView(
            store: store,
            actions: StatusBarPopoverActions(),
            initialMaintenanceExpanded: false
        )
        let collapsedRenderer = ImageRenderer(content: collapsedView)
        collapsedRenderer.scale = 2.0
        let collapsedImage = collapsedRenderer.cgImage
        XCTAssertNotNil(collapsedImage, "收起态 StatusBarPopoverView 应能离屏渲染出有效 CGImage")

        let expandedView = StatusBarPopoverView(
            store: store,
            actions: StatusBarPopoverActions(),
            initialMaintenanceExpanded: true
        )
        let expandedRenderer = ImageRenderer(content: expandedView)
        expandedRenderer.scale = 2.0
        let expandedImage = expandedRenderer.cgImage
        XCTAssertNotNil(expandedImage, "展开维护项的 StatusBarPopoverView 应能离屏渲染出有效 CGImage")

        if let collapsedImage, let expandedImage {
            XCTAssertEqual(collapsedImage.width, Int(StatusBarPopoverLayout.width * 2))
            XCTAssertEqual(expandedImage.width, Int(StatusBarPopoverLayout.width * 2))
            XCTAssertGreaterThan(expandedImage.height, collapsedImage.height, "展开维护与诊断后高度应大于收起态")
        }
    }

    // MARK: - Geometry Clamping Tests

    func testComputePopoverFrameClampsWithinScreenBounds() {
        let screenVisible = CGRect(x: 0, y: 0, width: 1440, height: 875)

        // Near right edge of screen: must keep 8pt right margin
        let rightButtonFrame = CGRect(x: 1400, y: 875, width: 28, height: 25)
        let rightClamped = StatusBarPopoverController.computePopoverFrame(
            buttonFrameInScreen: rightButtonFrame,
            screenVisibleFrame: screenVisible,
            contentHeight: 430
        )
        XCTAssertEqual(rightClamped.width, StatusBarPopoverLayout.width)
        XCTAssertEqual(rightClamped.maxX, screenVisible.maxX - 8, accuracy: 0.01)
        XCTAssertEqual(rightClamped.maxY, rightButtonFrame.minY - 6, accuracy: 0.01)

        // Near left edge of screen: must keep 8pt left margin
        let leftButtonFrame = CGRect(x: 12, y: 875, width: 28, height: 25)
        let leftClamped = StatusBarPopoverController.computePopoverFrame(
            buttonFrameInScreen: leftButtonFrame,
            screenVisibleFrame: screenVisible,
            contentHeight: 430
        )
        XCTAssertEqual(leftClamped.minX, screenVisible.minX + 8, accuracy: 0.01)
        XCTAssertEqual(leftClamped.maxY, leftButtonFrame.minY - 6, accuracy: 0.01)
    }

    func testResolveAnchorCorrectsStaleRightEdgeAndMultiDisplayStatusBarWindowFrames() {
        let externalScreen = StatusBarPopoverController.ScreenGeometry(
            frame: CGRect(x: 0, y: 0, width: 1920, height: 1080),
            visibleFrame: CGRect(x: 0, y: 0, width: 1920, height: 1050)
        )
        let builtInScreen = StatusBarPopoverController.ScreenGeometry(
            frame: CGRect(x: -1728, y: -37, width: 1728, height: 1117),
            visibleFrame: CGRect(x: -1728, y: -37, width: 1728, height: 1085)
        )
        let screens = [externalScreen, builtInScreen]

        // 1. macOS 26 控制中心导致 button.window.frame 滞留在右边缘 (x=1880, minY=1053)，
        //    而真实点击位于外接屏 x=1406 的 Vigil 图标处 → 必须校准到 x=1406 正下方（不得飘到 1596）
        let staleRightAnchor = StatusBarPopoverController.resolveAnchor(
            buttonFrameInScreen: CGRect(x: 1880, y: 1053, width: 34, height: 27),
            buttonScreenGeometry: externalScreen,
            mouseLocation: CGPoint(x: 1406, y: 1065),
            screens: screens,
            buttonWidth: 34
        )
        XCTAssertEqual(staleRightAnchor.screenVisibleFrame, externalScreen.visibleFrame)
        XCTAssertEqual(staleRightAnchor.buttonFrameInScreen.midX, 1406, accuracy: 0.01)
        XCTAssertEqual(staleRightAnchor.buttonFrameInScreen.minY, 1050, accuracy: 0.01)
        let popoverFromStale = StatusBarPopoverController.computePopoverFrame(
            buttonFrameInScreen: staleRightAnchor.buttonFrameInScreen,
            screenVisibleFrame: staleRightAnchor.screenVisibleFrame,
            contentHeight: 378
        )
        XCTAssertEqual(popoverFromStale.midX, 1406, accuracy: 0.01)
        XCTAssertEqual(popoverFromStale.maxY, 1044, accuracy: 0.01)

        // 2. 双屏场景：用户在内建 Retina 屏 (-512, 1064) 点击，而 button.window.frame 仍指着外接屏 1389
        let secondaryClickAnchor = StatusBarPopoverController.resolveAnchor(
            buttonFrameInScreen: CGRect(x: 1389, y: 1050, width: 34, height: 30),
            buttonScreenGeometry: externalScreen,
            mouseLocation: CGPoint(x: -512, y: 1064),
            screens: screens,
            buttonWidth: 34
        )
        XCTAssertEqual(secondaryClickAnchor.screenVisibleFrame, builtInScreen.visibleFrame)
        XCTAssertEqual(secondaryClickAnchor.buttonFrameInScreen.midX, -512, accuracy: 0.01)
        XCTAssertEqual(secondaryClickAnchor.buttonFrameInScreen.minY, 1048, accuracy: 0.01)

        // 3. button.window 为 nil 时，若点击在菜单栏内仍精准落在点击点下方（绝不回落到 maxX - 80）
        let nilWindowAnchor = StatusBarPopoverController.resolveAnchor(
            buttonFrameInScreen: nil,
            buttonScreenGeometry: nil,
            mouseLocation: CGPoint(x: 1406, y: 1062),
            screens: screens,
            buttonWidth: 34
        )
        XCTAssertEqual(nilWindowAnchor.buttonFrameInScreen.midX, 1406, accuracy: 0.01)
        XCTAssertEqual(nilWindowAnchor.screenVisibleFrame, externalScreen.visibleFrame)

        // 4. 正常一致场景：保留精确图标中点，并将略偏高的 minY 钳制到菜单栏底沿 visibleFrame.maxY
        let accurateAnchor = StatusBarPopoverController.resolveAnchor(
            buttonFrameInScreen: CGRect(x: 1389, y: 1053, width: 34, height: 27),
            buttonScreenGeometry: externalScreen,
            mouseLocation: CGPoint(x: 1402, y: 1065),
            screens: screens,
            buttonWidth: 34
        )
        XCTAssertEqual(accurateAnchor.buttonFrameInScreen.midX, 1406, accuracy: 0.01)
        XCTAssertEqual(accurateAnchor.buttonFrameInScreen.minY, 1050, accuracy: 0.01)
    }

    func testStatusBarPopoverSpringCurveHasCrispBounceAndSettlesCleanly() {
        XCTAssertEqual(StatusBarPopoverMotion.springProgress(elapsed: 0), 0, accuracy: 0.0001)
        XCTAssertEqual(
            StatusBarPopoverMotion.springProgress(elapsed: StatusBarPopoverMotion.openTotalDuration),
            1.0,
            accuracy: 0.0001
        )

        // 采样整条曲线验证存在清晰柔和微弹过冲（约 10%~18%），且不会过度晃动
        var peakProgress: Double = 0
        for step in 1...60 {
            let t = StatusBarPopoverMotion.openTotalDuration * (Double(step) / 60.0)
            peakProgress = max(peakProgress, StatusBarPopoverMotion.springProgress(elapsed: t))
        }
        XCTAssertGreaterThan(peakProgress, 1.08, "微弹弹簧应在峰值处产生肉眼可感知的轻度过冲")
        XCTAssertLessThan(peakProgress, 1.20, "微弹过冲应克制，避免橡皮筋式大幅回弹")

        // 透明度在 120ms 内完全显形，完整展现后半段微弹落位
        XCTAssertEqual(StatusBarPopoverMotion.openAlpha(elapsed: 0), 0, accuracy: 0.0001)
        XCTAssertGreaterThan(StatusBarPopoverMotion.openAlpha(elapsed: 0.06), 0.7)
        XCTAssertEqual(
            StatusBarPopoverMotion.openAlpha(elapsed: StatusBarPopoverMotion.openAlphaDuration),
            1.0,
            accuracy: 0.0001
        )

        // 退场单调缓出并在 100ms 结束
        XCTAssertEqual(StatusBarPopoverMotion.closeProgress(elapsed: 0), 0, accuracy: 0.0001)
        XCTAssertEqual(
            StatusBarPopoverMotion.closeProgress(elapsed: StatusBarPopoverMotion.closeDuration),
            1.0,
            accuracy: 0.0001
        )
    }

    // MARK: - Cost Audit Badge Resolution Tests

    func testResolveCostAuditBadgeNilAndAnalyzing() {
        let nilBadge = StatusBarPopoverView.resolveCostAuditBadge(for: nil)
        XCTAssertEqual(nilBadge.text, "诊断")
        XCTAssertEqual(nilBadge.tint, PulsePalette.metaText)

        let analyzingSnapshot = CostAuditSnapshot(
            status: .analyzing,
            totals: CostAuditTotals(burnInput: 100_000, cacheRead: 900_000, wasteRatio: 0.42),
            guardrailScorecard: EfficiencyGuardScorecard(totalIntercepts: 5)
        )
        let analyzingBadge = StatusBarPopoverView.resolveCostAuditBadge(for: analyzingSnapshot)
        XCTAssertEqual(analyzingBadge.text, "分析中")
        XCTAssertEqual(analyzingBadge.tint, PulsePalette.sky)
    }

    func testResolveCostAuditBadgePrioritizesGuardrailIntercepts() {
        let snapshot = CostAuditSnapshot(
            status: .ready,
            totals: CostAuditTotals(
                taskCount: 12,
                burnInput: 181_000_000,
                cacheRead: 3_386_000_000,
                wasteRatio: 0.4244
            ),
            guardrailScorecard: EfficiencyGuardScorecard(totalIntercepts: 5)
        )
        let badge = StatusBarPopoverView.resolveCostAuditBadge(for: snapshot)
        XCTAssertEqual(badge.text, "已拦 5 次")
        XCTAssertEqual(badge.tint, PulsePalette.emerald)
        XCTAssertFalse(badge.text.contains("浪费"))
    }

    func testResolveCostAuditBadgeHealthyAndLowCacheHitRatesNeverShowWaste() {
        // 3,386M / (181M + 3,386M) = 94.93% -> "缓存 95%"
        let healthySnapshot = CostAuditSnapshot(
            status: .ready,
            totals: CostAuditTotals(
                taskCount: 18,
                burnInput: 181_000_000,
                cacheRead: 3_386_000_000,
                wasteRatio: 0.4244
            ),
            guardrailScorecard: EfficiencyGuardScorecard(totalIntercepts: 0)
        )
        let healthyBadge = StatusBarPopoverView.resolveCostAuditBadge(for: healthySnapshot)
        XCTAssertEqual(healthyBadge.text, "缓存 95%")
        XCTAssertEqual(healthyBadge.tint, PulsePalette.emerald)
        XCTAssertFalse(healthyBadge.text.contains("浪费"))

        // 70% boundary -> emerald
        let boundarySnapshot = CostAuditSnapshot(
            status: .ready,
            totals: CostAuditTotals(burnInput: 30_000, cacheRead: 70_000)
        )
        let boundaryBadge = StatusBarPopoverView.resolveCostAuditBadge(for: boundarySnapshot)
        XCTAssertEqual(boundaryBadge.text, "缓存 70%")
        XCTAssertEqual(boundaryBadge.tint, PulsePalette.emerald)

        // 40% low cache hit -> amber
        let lowSnapshot = CostAuditSnapshot(
            status: .ready,
            totals: CostAuditTotals(burnInput: 60_000, cacheRead: 40_000)
        )
        let lowBadge = StatusBarPopoverView.resolveCostAuditBadge(for: lowSnapshot)
        XCTAssertEqual(lowBadge.text, "缓存 40%")
        XCTAssertEqual(lowBadge.tint, PulsePalette.amber)
        XCTAssertFalse(lowBadge.text.contains("浪费"))

        // Zero input fallback: taskCount > 0 -> "N 任务", else "诊断"
        let taskOnlySnapshot = CostAuditSnapshot(
            status: .ready,
            totals: CostAuditTotals(taskCount: 4)
        )
        XCTAssertEqual(StatusBarPopoverView.resolveCostAuditBadge(for: taskOnlySnapshot).text, "4 任务")

        let emptySnapshot = CostAuditSnapshot(status: .ready, totals: CostAuditTotals())
        XCTAssertEqual(StatusBarPopoverView.resolveCostAuditBadge(for: emptySnapshot).text, "诊断")
    }

    // MARK: - macOS 26 Forbidden Modifier Static Audit

    func testMacOS26ForbiddenModifiersAbsentInPopoverFiles() throws {
        let testsFile = URL(fileURLWithPath: #filePath)
        let macosRoot = testsFile
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos

        let targetFiles = [
            macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/StatusBarPopoverView.swift"),
            macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Window/StatusBarPopoverController.swift"),
            macosRoot.appendingPathComponent("Sources/AgentPulseNotch/State/VigilResourceMonitor.swift"),
        ]

        let forbiddenTokens = [
            ".blur(",
            ".compositingGroup()",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
        ]

        for fileURL in targetFiles {
            let source = try String(contentsOf: fileURL, encoding: .utf8)
            for token in forbiddenTokens {
                XCTAssertFalse(
                    source.contains(token),
                    "\(fileURL.lastPathComponent) 不得包含 macOS 26 禁用修饰符 `\(token)`"
                )
            }
        }
    }

    func testResolveExperienceBadgeShowsPendingSemanticHintWhenManualOnlyAndLlmEnabled() {
        let store = makeIsolatedStore(connected: true)
        let activeRole = LlmActiveRoleView(
            profileId: "pi:deepseek",
            providerName: "DeepSeek",
            model: "deepseek-chat",
            hasApiKey: true
        )
        store.handle(.llmConfigSnapshot(
            snapshot: LlmConfigSnapshot(enabled: true, activeAssetReview: activeRole),
            ts: 100
        ))
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [],
            lastDecision: nil,
            rejectedCandidates: nil,
            distillPolicy: DistillPolicyConfig(idleSemanticBudgetPerDay: 0),
            migrationNotice: nil,
            legacyAuditFindings: [],
            idleBudgetStatus: DistillIdleBudgetStatus(
                usedToday: 0,
                dailyLimit: 0,
                dateKey: "2026-12-11",
                hasLlmConfigured: true,
                pendingSemanticCount: 4
            ),
            liveDistillPrompts: nil,
            unreadCandidateCount: 0,
            ts: 101
        ))

        let hintBadge = StatusBarPopoverView.resolveExperienceBadge(for: store)
        XCTAssertEqual(hintBadge.text, "4 线索")
        XCTAssertEqual(hintBadge.tint, PulsePalette.sky)

        // 线索少于 3 条时不提醒
        store.applyAssetCandidatesUpdate(
            [],
            idleBudgetStatus: DistillIdleBudgetStatus(
                usedToday: 0,
                dailyLimit: 0,
                dateKey: "2026-12-11",
                hasLlmConfigured: true,
                pendingSemanticCount: 2
            ),
            unreadCandidateCount: 0
        )
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "已同步")

        // 开启后台自动配额（dailyLimit > 0）时不提醒
        store.applyAssetCandidatesUpdate(
            [],
            idleBudgetStatus: DistillIdleBudgetStatus(
                usedToday: 0,
                dailyLimit: 15,
                dateKey: "2026-12-11",
                hasLlmConfigured: true,
                pendingSemanticCount: 5
            ),
            unreadCandidateCount: 0
        )
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "已同步")

        // 存在待审候选时优先显示待审数量
        store.applyAssetCandidatesUpdate(
            [makeCandidate(id: "cand-prio")],
            idleBudgetStatus: DistillIdleBudgetStatus(
                usedToday: 0,
                dailyLimit: 0,
                dateKey: "2026-12-11",
                hasLlmConfigured: true,
                pendingSemanticCount: 5
            ),
            unreadCandidateCount: 0
        )
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "1 待审")
    }

    // MARK: - 7-Day Snooze & Resource Monitor Tests

    func testJitTriggerSnoozeExpiry() {
        let store = makeIsolatedStore(connected: true)
        let t0 = Date(timeIntervalSince1970: 1_760_000_000)
        store.dismissJitTrigger(.unusedRules, snoozeDays: 7, now: t0)
        XCTAssertTrue(store.isJitTriggerSnoozed(.unusedRules, now: t0.addingTimeInterval(6 * 86_400)))
        XCTAssertFalse(store.isJitTriggerSnoozed(.unusedRules, now: t0.addingTimeInterval(7 * 86_400 + 1)))
    }

    func testResourceSnapshotFormattingAndLoadLevels() {
        XCTAssertEqual(VigilResourceSnapshot.formatMemory(0), "0 MB")
        XCTAssertEqual(VigilResourceSnapshot.formatMemory(512 * 1024), "1 MB")
        XCTAssertEqual(VigilResourceSnapshot.formatMemory(128 * 1_048_576), "128 MB")
        XCTAssertEqual(VigilResourceSnapshot.formatMemory(1_610_612_736), "1.5 GB")

        XCTAssertEqual(VigilResourceSnapshot.formatCpu(12.3, hasSample: false), "—")
        XCTAssertEqual(VigilResourceSnapshot.formatCpu(-1.0, hasSample: true), "0.0%")
        XCTAssertEqual(VigilResourceSnapshot.formatCpu(0.04, hasSample: true), "0.0%")
        XCTAssertEqual(VigilResourceSnapshot.formatCpu(4.26, hasSample: true), "4.3%")
        XCTAssertEqual(VigilResourceSnapshot.formatCpu(14.6, hasSample: true), "15%")

        // Light load: totalCpu < 15% and totalMemory < 450 MB
        let lightSnap = VigilResourceSnapshot(
            app: ProcessResourceSample(pid: 10, memoryBytes: 120 * 1_048_576, cpuPercent: 4.5),
            daemon: ProcessResourceSample(pid: 20, memoryBytes: 180 * 1_048_576, cpuPercent: 5.5),
            hasCpuSample: true
        )
        XCTAssertEqual(lightSnap.totalMemoryBytes, 300 * 1_048_576)
        XCTAssertEqual(lightSnap.totalCpuPercent, 10.0, accuracy: 0.001)
        XCTAssertEqual(lightSnap.loadLevel, .light)
        XCTAssertEqual(lightSnap.statusLabel, "后台轻载")

        // Moderate load: CPU in [15%, 40%) or memory in [450 MB, 800 MB)
        let moderateCpuSnap = VigilResourceSnapshot(
            app: ProcessResourceSample(pid: 10, memoryBytes: 100 * 1_048_576, cpuPercent: 18.0),
            daemon: nil,
            hasCpuSample: true
        )
        XCTAssertEqual(moderateCpuSnap.loadLevel, .moderate)
        XCTAssertEqual(moderateCpuSnap.statusLabel, "运行平稳")

        let moderateMemFirstTick = VigilResourceSnapshot(
            app: ProcessResourceSample(pid: 10, memoryBytes: 500 * 1_048_576, cpuPercent: 0),
            daemon: nil,
            hasCpuSample: false
        )
        XCTAssertEqual(moderateMemFirstTick.loadLevel, .moderate)

        // Heavy load: CPU >= 40% or memory >= 800 MB
        let heavyCpuSnap = VigilResourceSnapshot(
            app: ProcessResourceSample(pid: 10, memoryBytes: 100 * 1_048_576, cpuPercent: 25.0),
            daemon: ProcessResourceSample(pid: 20, memoryBytes: 100 * 1_048_576, cpuPercent: 15.0),
            hasCpuSample: true
        )
        XCTAssertEqual(heavyCpuSnap.loadLevel, .heavy)
        XCTAssertEqual(heavyCpuSnap.statusLabel, "负载偏高")

        let heavyMemSnap = VigilResourceSnapshot(
            app: ProcessResourceSample(pid: 10, memoryBytes: 850 * 1_048_576, cpuPercent: 1.0),
            daemon: nil,
            hasCpuSample: true
        )
        XCTAssertEqual(heavyMemSnap.loadLevel, .heavy)
    }

    func testResourceMonitorDeltaCpuCalculationWithInjectedSampler() throws {
        let nowNsBox = MutableSendableBox<UInt64>(10_000_000_000)
        let appRawBox = MutableSendableBox(
            RawProcessUsageSample(pid: 101, memoryBytes: 90 * 1_048_576, cpuTimeNs: 500_000_000)
        )
        let daemonRawBox = MutableSendableBox(
            RawProcessUsageSample(pid: 202, memoryBytes: 140 * 1_048_576, cpuTimeNs: 300_000_000)
        )

        let monitor = VigilResourceMonitor(
            sampler: { pid in
                if pid == 101 { return appRawBox.value }
                if pid == 202 { return daemonRawBox.value }
                return nil
            },
            nowNsProvider: { nowNsBox.value }
        )

        // Tick 1: immediate memory sample, no CPU delta yet
        monitor.sampleOnce(appPid: 101, daemonPid: 202)
        let first = try XCTUnwrap(monitor.snapshot)
        XCTAssertFalse(first.hasCpuSample)
        XCTAssertEqual(first.app.memoryBytes, 90 * 1_048_576)
        XCTAssertEqual(first.daemon?.memoryBytes, 140 * 1_048_576)
        XCTAssertEqual(first.totalMemoryBytes, 230 * 1_048_576)
        XCTAssertEqual(first.app.cpuPercent, 0, accuracy: 0.001)
        XCTAssertEqual(first.daemon?.cpuPercent ?? -1, 0, accuracy: 0.001)

        // Tick 2: +1s wall time, +50ms App CPU (5.0%), +25ms Daemon CPU (2.5%)
        nowNsBox.value += 1_000_000_000
        appRawBox.value = RawProcessUsageSample(pid: 101, memoryBytes: 92 * 1_048_576, cpuTimeNs: 550_000_000)
        daemonRawBox.value = RawProcessUsageSample(pid: 202, memoryBytes: 145 * 1_048_576, cpuTimeNs: 325_000_000)

        monitor.sampleOnce(appPid: 101, daemonPid: 202)
        let second = try XCTUnwrap(monitor.snapshot)
        XCTAssertTrue(second.hasCpuSample)
        XCTAssertEqual(second.app.cpuPercent, 5.0, accuracy: 0.01)
        XCTAssertEqual(try XCTUnwrap(second.daemon?.cpuPercent), 2.5, accuracy: 0.01)
        XCTAssertEqual(second.totalCpuPercent, 7.5, accuracy: 0.01)
        XCTAssertEqual(second.loadLevel, .light)
    }

    func testResourceMonitorRealSelfProcessSampling() throws {
        let selfPid = ProcessInfo.processInfo.processIdentifier
        let raw = try XCTUnwrap(
            VigilResourceMonitor.readProcessUsage(pid: selfPid),
            "应对当前进程返回有效 proc_pid_rusage 采样"
        )
        XCTAssertEqual(raw.pid, selfPid)
        XCTAssertGreaterThan(raw.memoryBytes, 0)
    }

    func testStatusBarPopoverOffscreenRenderWithResourceMonitorCollapsedAndExpanded() {
        let store = makeIsolatedStore(connected: true)
        let nowNsBox = MutableSendableBox<UInt64>(1_000_000_000)
        let monitor = VigilResourceMonitor(
            sampler: { pid in
                if pid == 111 {
                    return RawProcessUsageSample(pid: 111, memoryBytes: 96 * 1_048_576, cpuTimeNs: 100_000_000)
                }
                if pid == 222 {
                    return RawProcessUsageSample(pid: 222, memoryBytes: 164 * 1_048_576, cpuTimeNs: 200_000_000)
                }
                return nil
            },
            nowNsProvider: { nowNsBox.value }
        )
        monitor.sampleOnce(appPid: 111, daemonPid: 222)
        nowNsBox.value += 1_000_000_000
        monitor.sampleOnce(appPid: 111, daemonPid: 222)

        let collapsedView = StatusBarPopoverView(
            store: store,
            actions: StatusBarPopoverActions(),
            resourceMonitor: monitor,
            initialResourceExpanded: false
        )
        let collapsedRenderer = ImageRenderer(content: collapsedView)
        collapsedRenderer.scale = 2.0
        let collapsedImage = collapsedRenderer.cgImage
        XCTAssertNotNil(collapsedImage, "收起资源分项的 StatusBarPopoverView 应能离屏渲染出有效 CGImage")

        let expandedView = StatusBarPopoverView(
            store: store,
            actions: StatusBarPopoverActions(),
            resourceMonitor: monitor,
            initialResourceExpanded: true
        )
        let expandedRenderer = ImageRenderer(content: expandedView)
        expandedRenderer.scale = 2.0
        let expandedImage = expandedRenderer.cgImage
        XCTAssertNotNil(expandedImage, "展开资源分项的 StatusBarPopoverView 应能离屏渲染出有效 CGImage")

        if let collapsedImage, let expandedImage {
            XCTAssertEqual(collapsedImage.width, Int(StatusBarPopoverLayout.width * 2))
            XCTAssertEqual(expandedImage.width, Int(StatusBarPopoverLayout.width * 2))
            XCTAssertGreaterThan(expandedImage.height, collapsedImage.height, "展开 App 与 Daemon 资源分项后高度应大于收起态")
        }
    }

    func testWorkflowRecommendationBadgeRequiresCasesAndRespectsSnooze() {
        let store = makeIsolatedStore(connected: true)
        let noCasesPlaybook = HarnessPlaybookItem(
            id: "pb-no-case",
            title: "无案例策略",
            agents: [HarnessPlaybookAgentState(sourceId: "claude-code", enabled: false, recommended: true)],
            cases: []
        )
        let withCasesPlaybook = HarnessPlaybookItem(
            id: "pb-with-case",
            title: "分批检索减少返工",
            agents: [HarnessPlaybookAgentState(sourceId: "claude-code", enabled: false, recommended: true)],
            cases: [
                HarnessPlaybookCase(
                    id: "case-1",
                    agent: "claude-code",
                    projectName: "Vigil",
                    occurredAt: 1000,
                    summary: "连续全量读大文件导致耗时增加"
                ),
            ]
        )

        store.handle(.harnessWorkshopUpdate(
            workshop: HarnessWorkshopSnapshot(status: .ready, playbooks: [noCasesPlaybook]),
            ts: 100
        ))
        XCTAssertTrue(store.pendingWorkflowRecommendations.isEmpty)
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "已同步")

        store.handle(.harnessWorkshopUpdate(
            workshop: HarnessWorkshopSnapshot(status: .ready, playbooks: [noCasesPlaybook, withCasesPlaybook]),
            ts: 101
        ))
        XCTAssertEqual(store.pendingWorkflowRecommendations.map(\.id), ["pb-with-case"])
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "1 条新建议")

        store.dismissJitTrigger(.workflowRecommendation, snoozeDays: 7)
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "已同步")
    }

    func testDoNotDisturbToggleCollapsesNotchAndRendersMenuCard() {
        let store = makeIsolatedStore(connected: true)

        store.setExpanded(true)
        XCTAssertTrue(store.isExpanded)
        XCTAssertFalse(store.isDoNotDisturbEnabled)

        store.toggleDoNotDisturb()
        XCTAssertTrue(store.isDoNotDisturbEnabled)
        XCTAssertFalse(store.isExpanded, "开启免打扰时应自动收起已展开的灵动岛")

        // 免打扰模式下渲染菜单栏卡片不应崩溃
        let dndPopover = StatusBarPopoverView(store: store, actions: StatusBarPopoverActions())
        let renderer = ImageRenderer(content: dndPopover)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)

        store.toggleDoNotDisturb()
        XCTAssertFalse(store.isDoNotDisturbEnabled)
    }

    func testPopoverPrewarmIsSafeNoOpUnderTestsAndKeepsClosedState() {
        let store = makeIsolatedStore(connected: true)
        let controller = StatusBarPopoverController(store: store, actions: StatusBarPopoverActions())
        controller.prewarm()
        XCTAssertFalse(controller.isShown)
    }

    // MARK: - Transparent Canvas & CoreAnimation Contract Tests

    func testComputeCanvasFrameAndContentFrameInCanvas() {
        XCTAssertEqual(StatusBarPopoverController.ShadowInsets.horizontal, 28)
        XCTAssertEqual(StatusBarPopoverController.ShadowInsets.bottom, 30)
        XCTAssertEqual(StatusBarPopoverController.ShadowInsets.top, 6)

        let screenVisible = CGRect(x: 0, y: 0, width: 1440, height: 875)
        let buttonFrame = CGRect(x: 1180, y: 875, width: 30, height: 25)
        let contentFrame = StatusBarPopoverController.computePopoverFrame(
            buttonFrameInScreen: buttonFrame,
            screenVisibleFrame: screenVisible,
            contentHeight: 430
        )
        let canvasFrame = StatusBarPopoverController.computeCanvasFrame(forContentFrame: contentFrame)

        XCTAssertEqual(canvasFrame.origin.x, contentFrame.origin.x - 28, accuracy: 0.01)
        XCTAssertEqual(canvasFrame.origin.y, contentFrame.origin.y - 30, accuracy: 0.01)
        XCTAssertEqual(canvasFrame.width, contentFrame.width + 56, accuracy: 0.01)
        XCTAssertEqual(canvasFrame.height, contentFrame.height + 36, accuracy: 0.01)
        // 硬回归守卫：透明阴影画布顶边严禁侵入顶部菜单栏，确保隔壁图标首击直达不被吞
        XCTAssertLessThanOrEqual(canvasFrame.maxY, screenVisible.maxY + 0.01)

        let innerFrame = StatusBarPopoverController.contentFrameInCanvas(contentSize: contentFrame.size)
        XCTAssertEqual(innerFrame.origin.x, 28, accuracy: 0.01)
        XCTAssertEqual(innerFrame.origin.y, 30, accuracy: 0.01)
        XCTAssertEqual(innerFrame.size, contentFrame.size)

        // AppKit 非 flipped 坐标系下，画布原点 + 内边距偏移必须精确还原内容窗口在屏幕上的真实坐标
        XCTAssertEqual(canvasFrame.origin.x + innerFrame.origin.x, contentFrame.origin.x, accuracy: 0.01)
        XCTAssertEqual(canvasFrame.origin.y + innerFrame.origin.y, contentFrame.origin.y, accuracy: 0.01)
    }

    func testStatusBarPopoverMotionSpringParametersMatchResponseAndDampingFraction() {
        let omegaN = (2.0 * Double.pi) / StatusBarPopoverMotion.openResponse
        let expectedStiffness = omegaN * omegaN
        let expectedDamping = 2.0 * StatusBarPopoverMotion.openDampingFraction * omegaN

        XCTAssertEqual(Double(StatusBarPopoverMotion.springStiffness), expectedStiffness, accuracy: 0.01)
        XCTAssertEqual(Double(StatusBarPopoverMotion.springDamping), expectedDamping, accuracy: 0.01)
    }

    func testStatusBarPopoverUsesCoreAnimationAndLeftMouseUpTrigger() throws {
        let testsFile = URL(fileURLWithPath: #filePath)
        let macosRoot = testsFile
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos

        let controllerSource = try String(
            contentsOf: macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Window/StatusBarPopoverController.swift"),
            encoding: .utf8
        )
        XCTAssertFalse(controllerSource.contains("CADisplayLink"))
        XCTAssertFalse(controllerSource.contains("setFrameOrigin"))
        XCTAssertFalse(controllerSource.contains("invalidateShadow"))
        XCTAssertTrue(controllerSource.contains("CASpringAnimation"))
        XCTAssertTrue(controllerSource.contains("shadowPath"))
        XCTAssertTrue(controllerSource.contains("hasShadow = false"))

        let appDelegateSource = try String(
            contentsOf: macosRoot.appendingPathComponent("Sources/AgentPulseNotch/App/AppDelegate.swift"),
            encoding: .utf8
        )
        XCTAssertFalse(appDelegateSource.contains(".leftMouseDown"))
        XCTAssertTrue(appDelegateSource.contains(".leftMouseUp"))
        XCTAssertFalse(appDelegateSource.contains("preloadWindowIfNeeded()"))
    }

    func testStatusBarPopoverPlacesToolsInQuickGridAndRemovesClearCompletedRow() throws {
        let testsFile = URL(fileURLWithPath: #filePath)
        let macosRoot = testsFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let viewSource = try String(
            contentsOf: macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/StatusBarPopoverView.swift"),
            encoding: .utf8
        )
        XCTAssertFalse(viewSource.contains("title: \"清空已结束任务\""), "菜单栏快捷列表不再展示「清空已结束任务」")
        XCTAssertFalse(viewSource.contains("title: \"规则与清理\""), "2×2 卡片右上角不再展示「规则与清理」")
        XCTAssertTrue(viewSource.contains("title: \"工具与运行\""), "2×2 卡片右上角应展示「工具与运行」")
        XCTAssertFalse(viewSource.contains("id: \"data_sources\""), "底部列表不应重复保留「工具与运行」")
    }
}

private final class MutableSendableBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Value

    init(_ value: Value) {
        self.storage = value
    }

    var value: Value {
        get {
            lock.lock()
            defer { lock.unlock() }
            return storage
        }
        set {
            lock.lock()
            defer { lock.unlock() }
            storage = newValue
        }
    }
}
