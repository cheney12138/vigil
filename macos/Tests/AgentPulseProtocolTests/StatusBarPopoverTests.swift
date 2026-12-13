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

    // MARK: - Live Banner Priority Tests (All 6 Levels)

    func testResolveLiveBannerPriority1Disconnected() {
        let store = makeIsolatedStore(connected: false)
        store.pendingInteractions = [makeInteraction()]
        store.assetCandidates = [makeCandidate()]

        let banner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(banner.title, "后台服务未连接")
        XCTAssertEqual(banner.actionLabel, "启动服务")
        XCTAssertEqual(banner.tone, .critical)
        XCTAssertEqual(banner.action, .startDaemon)
    }

    func testResolveLiveBannerPriority2PendingInteractionOverridesLowerTiers() {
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

        let banner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(banner.title, "有 2 项审批待确认")
        XCTAssertEqual(banner.actionLabel, "去处理 ↗")
        XCTAssertEqual(banner.tone, .warning)
        XCTAssertEqual(banner.action, .expandNotch)
    }

    func testResolveLiveBannerPriority3UnreadDistillCandidates() {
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

        let banner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(banner.title, "经验提取发现 2 条新规则")
        XCTAssertEqual(banner.actionLabel, "去查看 ↗")
        XCTAssertEqual(banner.tone, .accent)
        XCTAssertEqual(banner.action, .openExperience)
    }

    func testResolveLiveBannerPriority4LegacyAuditFindings() {
        let store = makeIsolatedStore(connected: true)
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [makeCandidate()],
            lastDecision: nil,
            rejectedCandidates: nil,
            distillPolicy: nil,
            migrationNotice: nil,
            legacyAuditFindings: [makeLegacyFinding(id: "l1"), makeLegacyFinding(id: "l2")],
            idleBudgetStatus: nil,
            liveDistillPrompts: nil,
            unreadCandidateCount: 0,
            ts: 1_759_260_000_000
        ))

        let banner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(banner.title, "2 条存量规则待复检")
        XCTAssertEqual(banner.actionLabel, "去查看 ↗")
        XCTAssertEqual(banner.tone, .warning)
        XCTAssertEqual(banner.action, .openLegacyAudit)
    }

    func testResolveLiveBannerPriority5PendingReviewCandidates() {
        let store = makeIsolatedStore(connected: true)
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [makeCandidate(id: "c1"), makeCandidate(id: "c2"), makeCandidate(id: "c3")],
            lastDecision: nil,
            rejectedCandidates: nil,
            distillPolicy: nil,
            migrationNotice: nil,
            legacyAuditFindings: [],
            idleBudgetStatus: nil,
            liveDistillPrompts: nil,
            unreadCandidateCount: 0,
            ts: 1_759_260_000_000
        ))

        let banner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(banner.title, "经验提取 · 3 条待审规则")
        XCTAssertEqual(banner.actionLabel, "去审阅")
        XCTAssertEqual(banner.tone, .accentSubtle)
        XCTAssertEqual(banner.action, .openExperience)
    }

    func testResolveLiveBannerPriority6DefaultMonitoringStates() throws {
        let store = makeIsolatedStore(connected: true)

        // 6a. Red alert workspace
        let redWorkspace = try makeWorkspace(id: "ws-red", isBusy: true, hasRedAlert: true)
        let normalWorkspace = try makeWorkspace(id: "ws-ok", isBusy: true, hasRedAlert: false)
        store.workspaces = [redWorkspace, normalWorkspace]
        let redBanner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(redBanner.title, "需关注 · 1 个项目异常")
        XCTAssertEqual(redBanner.tone, .alertRed)
        XCTAssertEqual(redBanner.action, .expandNotch)

        // 6b. Healthy running workspaces
        store.workspaces = [normalWorkspace]
        let runningBanner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(runningBanner.title, "运行中 · 1 个项目")
        XCTAssertEqual(runningBanner.tone, .healthy)

        // 6c. Idle with ready sources
        store.workspaces = []
        store.handle(.agentSourcesUpdate(
            agentSources: [
                AgentSourceStatus(id: "claude-code", monitoringEnabled: true, detectedOnDisk: true, activeSessionCount: 0, hookSupported: true, hookInstalled: false),
                AgentSourceStatus(id: "codex", monitoringEnabled: true, detectedOnDisk: true, activeSessionCount: 1, hookSupported: true, hookInstalled: false),
                AgentSourceStatus(id: "pi", monitoringEnabled: false, detectedOnDisk: true, activeSessionCount: 0, hookSupported: true, hookInstalled: false),
            ],
            lastResult: nil,
            ts: 1_759_260_000_000
        ))
        let guardingBanner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(guardingBanner.title, "运行中 · 监听 2 个工具")
        XCTAssertEqual(guardingBanner.tone, .idle)

        // 6d. Idle without ready sources
        store.handle(.agentSourcesUpdate(
            agentSources: [
                AgentSourceStatus(id: "claude-code", monitoringEnabled: true, detectedOnDisk: false, activeSessionCount: 0, hookSupported: true, hookInstalled: false),
            ],
            lastResult: nil,
            ts: 1_759_260_000_000
        ))
        let readyBanner = StatusBarPopoverView.resolveLiveBanner(for: store)
        XCTAssertEqual(readyBanner.title, "Vigil 就绪 · 等待任务")
        XCTAssertEqual(readyBanner.tone, .idle)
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
}
