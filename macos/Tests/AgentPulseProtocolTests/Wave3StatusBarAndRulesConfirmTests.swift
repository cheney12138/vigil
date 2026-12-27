import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class Wave3StatusBarAndRulesConfirmTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    @MainActor
    private func makeIsolatedStore(connected: Bool = true) -> PulseStore {
        let suiteName = "Wave3StatusBarAndRulesConfirmTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-wave3a-\(UUID().uuidString).sock")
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
            title: "禁止跳过测试校验",
            draftContent: "提交前先跑对应测试。",
            targetPath: "/tmp/AGENTS.md",
            displayTargetPath: "AGENTS.md"
        )
    }

    private func macosRootURL() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }

    // MARK: - 1. StatusBarPopover Experience Tile Routing Parity

    @MainActor
    func testResolveExperienceRouteMatchesAdvertisedState() {
        let store = makeIsolatedStore(connected: true)

        // Default -> .experience
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceRoute(for: store), .experience)
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "已同步")

        // Pending review (unread) takes precedence over zombie & convertible -> .unusedRulesCleanup(.pendingReview)
        store.handle(.contextAblationSnapshot(
            requestId: "r-1",
            ok: true,
            snapshot: ContextAblationSnapshot(
                zombieCount: 4,
                zombieEstimatedTokens: 8_000,
                mechanicalCandidateCount: 3
            ),
            error: nil,
            ts: 1_760_000_000_000
        ))
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [makeCandidate(id: "c1")],
            lastDecision: nil,
            rejectedCandidates: nil,
            distillPolicy: nil,
            migrationNotice: nil,
            legacyAuditFindings: [],
            idleBudgetStatus: nil,
            liveDistillPrompts: nil,
            unreadCandidateCount: 2,
            ts: 1_760_000_000_100
        ))
        XCTAssertEqual(
            StatusBarPopoverView.resolveExperienceRoute(for: store),
            .unusedRulesCleanup(.pendingReview)
        )
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "+2 新")

        // Pending review without unread still routes to .pendingReview
        store.applyAssetCandidatesUpdate(
            [makeCandidate(id: "c1")],
            idleBudgetStatus: nil,
            unreadCandidateCount: 0
        )
        XCTAssertEqual(
            StatusBarPopoverView.resolveExperienceRoute(for: store),
            .unusedRulesCleanup(.pendingReview)
        )
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "1 待审")

        // Clearing pending review exposes unused/idle skills -> .unusedRulesCleanup(.unused)
        store.applyAssetCandidatesUpdate(
            [],
            idleBudgetStatus: nil,
            unreadCandidateCount: 0
        )
        XCTAssertEqual(
            StatusBarPopoverView.resolveExperienceRoute(for: store),
            .unusedRulesCleanup(.unused)
        )
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "4 项闲置")

        // Convertible rules (mechanicalCandidateCount > 0) -> .unusedRulesCleanup(.convertible)
        store.handle(.contextAblationSnapshot(
            requestId: "r-2",
            ok: true,
            snapshot: ContextAblationSnapshot(
                zombieCount: 0,
                mechanicalCandidateCount: 3
            ),
            error: nil,
            ts: 1_760_000_000_200
        ))
        XCTAssertEqual(
            StatusBarPopoverView.resolveExperienceRoute(for: store),
            .unusedRulesCleanup(.convertible)
        )
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "3 条可转")

        // Convertible rules (mechanicalFileCount > 0 even when mechanicalCandidateCount == 0)
        store.handle(.contextAblationSnapshot(
            requestId: "r-3",
            ok: true,
            snapshot: ContextAblationSnapshot(
                zombieCount: 0,
                mechanicalCandidateCount: 0,
                mechanicalFileCount: 2
            ),
            error: nil,
            ts: 1_760_000_000_300
        ))
        XCTAssertEqual(
            StatusBarPopoverView.resolveExperienceRoute(for: store),
            .unusedRulesCleanup(.convertible)
        )
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "2 份可转")

        // Workflow recommendation routes directly to playbook id when no higher-priority item exists
        store.handle(.contextAblationSnapshot(
            requestId: "r-4",
            ok: true,
            snapshot: ContextAblationSnapshot(zombieCount: 0, mechanicalCandidateCount: 0),
            error: nil,
            ts: 1_760_000_000_400
        ))
        let playbook = HarnessPlaybookItem(
            id: "pb-wave3",
            title: "分批检索减少返工",
            agents: [HarnessPlaybookAgentState(sourceId: "claude-code", enabled: false, recommended: true)],
            cases: [
                HarnessPlaybookCase(
                    id: "case-1",
                    agent: "claude-code",
                    projectName: "Vigil",
                    occurredAt: 1000,
                    summary: "连续全量读大文件"
                )
            ]
        )
        store.handle(.harnessWorkshopUpdate(
            workshop: HarnessWorkshopSnapshot(status: .ready, playbooks: [playbook]),
            ts: 1_760_000_000_500
        ))
        XCTAssertEqual(
            StatusBarPopoverView.resolveExperienceRoute(for: store),
            .workflowRecommendation("pb-wave3")
        )
    }

    // MARK: - 2. In-Window Toast Overlay Render & Copy Alignment

    @MainActor
    func testStatusBarPopoverRendersToastOverlayCleanly() {
        let store = makeIsolatedStore(connected: true)
        store.showToast("已清空 2 个已结束任务")

        let popover = StatusBarPopoverView(store: store, actions: StatusBarPopoverActions())
        let renderer = ImageRenderer(content: popover)
        renderer.scale = 2.0
        let image = renderer.cgImage
        XCTAssertNotNil(image, "显示 Toast 时 StatusBarPopoverView 应正常离屏渲染")
        if let image {
            XCTAssertEqual(image.width, Int(StatusBarPopoverLayout.width * 2))
        }
    }

    func testStatusBarPopoverCopyBannerCleanupAndAppDelegateRouting() throws {
        let root = macosRootURL()
        let popoverSource = try String(
            contentsOf: root.appendingPathComponent("Sources/AgentPulseNotch/Views/StatusBarPopoverView.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(popoverSource.contains("toastLayer"))
        XCTAssertTrue(popoverSource.contains("title: \"消耗分析\""))
        XCTAssertFalse(popoverSource.contains("title: \"耗能与换窗\""))
        XCTAssertFalse(popoverSource.contains("case openLegacyAudit"))
        XCTAssertFalse(popoverSource.contains("case openImmuneReady"))
        XCTAssertFalse(popoverSource.contains("case openExperience"))
        XCTAssertFalse(popoverSource.contains("case openUnusedRulesCleanup"))

        let appDelegateSource = try String(
            contentsOf: root.appendingPathComponent("Sources/AgentPulseNotch/App/AppDelegate.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(appDelegateSource.contains("rulesCleanupFilter: self.store.totalPendingRuleReviewCount > 0 ? .pendingReview : nil"))
        XCTAssertTrue(appDelegateSource.contains("rulesCleanupFilter: .unused"))
        XCTAssertTrue(appDelegateSource.contains("vigil-managed-artifacts-inventory"))
    }

    // MARK: - 3. RulesAndAuditView Inline Delete Confirmation & Immune Anchor

    func testRulesAndAuditViewHasInlineDeleteConfirmAndImmuneAnchor() throws {
        let root = macosRootURL()
        let source = try String(
            contentsOf: root.appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/RulesAndAuditView.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(source.contains("@State private var confirmingDeleteRuleKey: String?"))
        XCTAssertTrue(source.contains("确认删除？"))
        XCTAssertTrue(source.contains("title: \"确认删除\""))
        XCTAssertTrue(source.contains("store.showToast(\"已删除拦截规则\")"))
        XCTAssertTrue(source.contains(".id(SettingsNavigationModel.autoGuardImmuneAnchorId)"))
        XCTAssertEqual(SettingsNavigationModel.autoGuardImmuneAnchorId, "vigil-immune-graduation-section")
        XCTAssertTrue(source.contains("enum HookHealthDisplayHelper"))

        // Verify RuleDeleteIconButton in humanFirstRuleRow only requests confirmation
        let deleteButtonRange = try XCTUnwrap(source.range(of: "RuleDeleteIconButton {"))
        let afterDeleteSnippet = String(source[deleteButtonRange.upperBound...].prefix(120))
        XCTAssertTrue(afterDeleteSnippet.contains("confirmingDeleteRuleKey = editKey"))
        XCTAssertFalse(afterDeleteSnippet.contains("deletePolicyRule"))
    }

    // MARK: - 4. Jargon Cleanup in OtlpReceiverSectionView & SettingsSchematics

    func testOtlpReceiverAndSchematicsCleanDeveloperJargon() throws {
        let root = macosRootURL()
        let otlpSource = try String(
            contentsOf: root.appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/OtlpReceiverSectionView.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(otlpSource.contains("VigilSettingsSection(\"其他 AI 工具接入\")"))
        XCTAssertTrue(otlpSource.contains("Text(\"本机协议接收服务\")"))
        XCTAssertFalse(otlpSource.contains("通用协议接入（OTLP）"))
        XCTAssertFalse(otlpSource.contains("本地 OTLP/HTTP 接收器"))

        // Env vars stay strictly preserved inside copyable snippet
        let snippet = OtlpReceiverPresentation.snippet(for: .genericSdk, endpoint: "http://127.0.0.1:12138")
        XCTAssertTrue(snippet.contains("OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:12138"))

        let schematicsSource = try String(
            contentsOf: root.appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/SettingsSchematics.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(schematicsSource.contains("label: \"本机通信地址\""))
        XCTAssertFalse(schematicsSource.contains("本地通信 (Socket)"))
        XCTAssertTrue(schematicsSource.contains("VigilAboutBrandHeroCard"))
        XCTAssertTrue(schematicsSource.contains("Agent 心电监护仪"))
    }
}
