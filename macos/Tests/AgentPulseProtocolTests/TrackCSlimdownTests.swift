import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class TrackCSlimdownTests: XCTestCase {

    private final class SentMessageRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [String] = []

        func append(_ line: String) {
            lock.lock()
            messages.append(line)
            lock.unlock()
        }

        func snapshot() -> [String] {
            lock.lock()
            defer { lock.unlock() }
            return messages
        }
    }

    @MainActor
    private func makeIsolatedStore() -> (PulseStore, PulseSocketClient, SentMessageRecorder) {
        let suiteName = "TrackCSlimdownTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackc-\(UUID().uuidString).sock"
        let client = PulseSocketClient(socketPath: socketPath)
        let recorder = SentMessageRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(socketPath: socketPath, client: client, userDefaults: defaults)
        return (store, client, recorder)
    }

    private func makeTraceDetail(traceId: String, sessionId: String = "sess-1") -> ImmuneTraceDetailDTO {
        ImmuneTraceDetailDTO(
            traceId: traceId,
            timestamp: 1_765_500_000_000,
            sessionId: sessionId,
            waveId: "wave-1",
            agent: "codex",
            ruleId: "compaction_floor_high",
            category: "hygiene",
            mode: "alert",
            evidence: ImmuneTraceEvidenceDTO(
                citedFactIds: [],
                summary: "summary",
                metrics: [:],
                thresholds: [:]
            ),
            counterfactual: ImmuneCounterfactualDTO(status: "inconclusive"),
            userFeedback: "none"
        )
    }

    // MARK: - 1. AntigravityAXApprovalBridge polling backoff & turbo short-circuit

    func testAxBridgePollingBacksOffWhenIdleEvenIfAntigravityIsFrontmost() {
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: true,
                hasUrgentActiveAntigravitySession: false
            ),
            AntigravityAXApprovalBridge.idlePollIntervalNs
        )

        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: false,
                hasUrgentActiveAntigravitySession: true
            ),
            AntigravityAXApprovalBridge.fastPollIntervalNs
        )

        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: true,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: false,
                hasUrgentActiveAntigravitySession: false
            ),
            AntigravityAXApprovalBridge.fastPollIntervalNs
        )
    }

    func testTurboModeIndicatorSkipsDeepChatNodesWhileKeepingToolbarAndShallowNodes() {
        XCTAssertTrue(
            AntigravityAXApprovalBridge.shouldCheckTurboModeIndicator(
                role: "AXButton",
                depth: 6,
                insideToolbar: false
            )
        )
        XCTAssertTrue(
            AntigravityAXApprovalBridge.shouldCheckTurboModeIndicator(
                role: "AXButton",
                depth: 32,
                insideToolbar: true
            )
        )
        XCTAssertFalse(
            AntigravityAXApprovalBridge.shouldCheckTurboModeIndicator(
                role: "AXButton",
                depth: 28,
                insideToolbar: false
            )
        )
        XCTAssertFalse(
            AntigravityAXApprovalBridge.shouldCheckTurboModeIndicator(
                role: "AXStaticText",
                depth: 24,
                insideToolbar: false
            )
        )
        XCTAssertFalse(
            AntigravityAXApprovalBridge.shouldCheckTurboModeIndicator(
                role: "AXGroup",
                depth: 4,
                insideToolbar: true
            )
        )
    }

    // MARK: - 2. ApprovalDiffReviewWindowController releases payload on close

    @MainActor
    func testApprovalDiffReviewWindowControllerClearsPayloadOnCloseAndWindowWillClose() {
        let (store, _, _) = makeIsolatedStore()
        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        let request = InteractionRequest(
            requestId: "req-trackc-1",
            kind: .permission,
            agentType: "claude",
            sessionId: "sess-trackc-1",
            cwd: "/tmp/vigil",
            projectName: "vigil",
            toolName: "Bash",
            createdAt: 1_765_500_000_000,
            expiresAt: 1_765_500_120_000,
            command: "git push origin feat/x",
            reason: "即将推送"
        )
        let target = ApprovalGitDiffTarget(
            repoPath: "/tmp/vigil",
            repoDisplayName: "vigil",
            actionKind: .push,
            includesWorkingTreeAction: false,
            includesPush: true
        )
        let snapshot = ApprovalRepoDiffSnapshot(
            repoPath: "/tmp/vigil",
            repoDisplayName: "vigil",
            scopeLabel: "待推送改动",
            commitSummary: "feat: test",
            files: [
                ApprovalChangedFileItem(
                    relativePath: "Sources/A.swift",
                    statusCode: "M",
                    addedCount: 10,
                    removedCount: 2,
                    preview: FileDiffPreview(
                        relativePath: "Sources/A.swift",
                        lines: [],
                        addedCount: 10,
                        removedCount: 2,
                        isTruncated: false,
                        isUntracked: false,
                        emptyReason: nil
                    )
                )
            ],
            emptyReason: nil,
            totalFileCount: 1,
            maxLinesPerFileLimit: ApprovalDiffReviewSession.fullLoadMaxLinesPerFile
        )

        controller.show(request: request, targets: [target], store: store, initialSnapshot: snapshot)
        controller.session.originalPathByDisplayPath = ["Sources/A.swift": "/tmp/vigil/Sources/A.swift"]
        controller.session.feedbackDraft = "请拆成两次提交"
        XCTAssertNotNil(controller.session.snapshot)

        controller.close()
        XCTAssertNil(controller.session.snapshot)
        XCTAssertNil(controller.session.request)
        XCTAssertTrue(controller.session.targets.isEmpty)
        XCTAssertTrue(controller.session.originalPathByDisplayPath.isEmpty)
        XCTAssertEqual(controller.session.feedbackDraft, "")
        XCTAssertNil(controller.session.selectedFilePath)
        XCTAssertNil(controller.session.mode)

        // Repeat with windowWillClose
        controller.show(request: request, targets: [target], store: store, initialSnapshot: snapshot)
        controller.session.originalPathByDisplayPath = ["Sources/A.swift": "/tmp/vigil/Sources/A.swift"]
        controller.session.feedbackDraft = "补充测试"
        controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        XCTAssertNil(controller.session.snapshot)
        XCTAssertNil(controller.session.request)
        XCTAssertTrue(controller.session.targets.isEmpty)
        XCTAssertTrue(controller.session.originalPathByDisplayPath.isEmpty)
        XCTAssertEqual(controller.session.feedbackDraft, "")
    }

    // MARK: - 3. SettingsWindowController idle teardown

    @MainActor
    func testSettingsWindowControllerReleasesWindowWhenClosedAndCancelsOnReopen() {
        let (store, _, _) = makeIsolatedStore()
        let controller = SettingsWindowController(store: store)
        var didNotifyTeardown = false
        controller.onIdleTeardown = {
            didNotifyTeardown = true
        }

        controller.showWindow(tab: .islandScreen)
        XCTAssertTrue(controller.hasRetainedWindow)
        XCTAssertTrue(controller.isWindowMounted)

        // Open window must refuse idle teardown
        XCTAssertFalse(controller.releaseWindowIfClosed())
        XCTAssertTrue(controller.hasRetainedWindow)

        // Closing schedules/allows release
        controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        XCTAssertFalse(controller.isWindowMounted)
        controller.scheduleIdleTeardown(afterNanoseconds: 60_000_000_000)
        XCTAssertTrue(controller.isIdleTeardownScheduled)

        // Reopening cancels pending teardown immediately and preserves window
        controller.showWindow(tab: .islandScreen)
        XCTAssertFalse(controller.isIdleTeardownScheduled)
        XCTAssertTrue(controller.hasRetainedWindow)

        // Closing and executing release frees retained window and invokes callback
        controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        XCTAssertTrue(controller.releaseWindowIfClosed())
        XCTAssertFalse(controller.hasRetainedWindow)
        XCTAssertTrue(didNotifyTeardown)
    }

    // MARK: - 4. PulseStore bounded maps & deferred prehydration

    @MainActor
    func testPulseStoreCapsImmuneTraceAndHygieneMapsAndPrunesRemovedSessions() {
        let (store, _, _) = makeIsolatedStore()

        // Cap immuneTraceDetails at 64
        for idx in 0..<80 {
            let traceId = "trace-detail-\(idx)"
            store.handle(.immuneTraceDetail(
                requestId: "req-\(idx)",
                ok: true,
                traceId: traceId,
                trace: makeTraceDetail(traceId: traceId),
                error: nil
            ))
        }
        XCTAssertEqual(store.immuneTraceDetails.count, PulseStore.maxCachedImmuneTraceDetails)
        XCTAssertNil(store.immuneTraceDetails["trace-detail-0"])
        XCTAssertNotNil(store.immuneTraceDetails["trace-detail-79"])

        // Cap immuneTraceFeedbackById at 128
        for idx in 0..<150 {
            let traceId = "trace-fb-\(idx)"
            store.handle(.immuneTraceFeedbackResult(
                requestId: "fb-\(idx)",
                ok: true,
                traceId: traceId,
                feedback: "false_positive",
                message: "ok"
            ))
        }
        XCTAssertEqual(store.immuneTraceFeedbackById.count, PulseStore.maxCachedImmuneTraceFeedback)
        XCTAssertNil(store.immuneTraceFeedbackById["trace-fb-0"])
        XCTAssertEqual(store.immuneTraceFeedbackById["trace-fb-149"], "false_positive")

        // Cap cleanedHygieneSessionIds at 64 and prune on sessionRemoved
        for idx in 0..<75 {
            store.recordCleanedHygieneSession("sess-hygiene-\(idx)", paths: ["/tmp/f-\(idx)"])
        }
        XCTAssertEqual(store.cleanedHygieneSessionIds.count, PulseStore.maxCleanedHygieneSessions)
        XCTAssertFalse(store.cleanedHygieneSessionIds.contains("sess-hygiene-0"))
        XCTAssertTrue(store.cleanedHygieneSessionIds.contains("sess-hygiene-74"))

        store.handle(.sessionRemoved(
            sessionId: "sess-hygiene-74",
            workspaces: nil,
            notch: nil,
            ts: 1_765_500_000_000
        ))
        XCTAssertFalse(store.cleanedHygieneSessionIds.contains("sess-hygiene-74"))
    }

    @MainActor
    func testHandleConnectionStatusChangedDoesNotEagerlyTrigger30DayPrehydration() {
        let (store, _, recorder) = makeIsolatedStore()
        store.handleConnectionStatusChanged(true)

        let sent = recorder.snapshot()
        XCTAssertFalse(sent.contains { $0.contains("\"context_ablation_scan\"") })
        XCTAssertFalse(sent.contains { $0.contains("\"immune_audit_summary\"") })
    }

    // MARK: - 5. Approval & Question popup non-stealing focus contract

    @MainActor
    func testKeyWindowEligibilityPureHelpersRequireInlineInput() {
        XCTAssertFalse(
            NotchPanelController.shouldAllowKeyWindow(isExpanded: false, isInlineInputActive: false)
        )
        XCTAssertFalse(
            NotchPanelController.shouldAllowKeyWindow(isExpanded: true, isInlineInputActive: false)
        )
        XCTAssertFalse(
            NotchPanelController.shouldAllowKeyWindow(isExpanded: false, isInlineInputActive: true)
        )
        XCTAssertTrue(
            NotchPanelController.shouldAllowKeyWindow(isExpanded: true, isInlineInputActive: true)
        )

        XCTAssertFalse(
            FloatingWindowPanelController.shouldAllowKeyWindow(isFloatingWindowShaded: true, isInlineInputActive: false)
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAllowKeyWindow(isFloatingWindowShaded: false, isInlineInputActive: false)
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAllowKeyWindow(isFloatingWindowShaded: true, isInlineInputActive: true)
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldAllowKeyWindow(isFloatingWindowShaded: false, isInlineInputActive: true)
        )
    }

    @MainActor
    func testPanelControllersDoNotAllowKeyFocusOnPendingApprovalUntilInlineInputEngaged() {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let pendingApproval = InteractionRequest(
            requestId: "req-focus-guard-approval",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-focus-guard",
            cwd: "/tmp/vigil",
            projectName: "vigil",
            toolName: "Bash",
            createdAt: nowMs,
            expiresAt: nowMs + 120_000,
            command: "git status",
            reason: "需要确认"
        )

        // NotchPanelController
        do {
            let (store, _, _) = makeIsolatedStore()
            let controller = NotchPanelController(store: store)
            addTeardownBlock {
                Task { @MainActor in
                    controller.hide()
                }
            }

            XCTAssertTrue(controller.panelBecomesKeyOnlyIfNeededForTesting)

            store.pendingInteractions = [pendingApproval]
            store.isExpanded = true
            controller.syncKeyWindowEligibilityForTesting()
            XCTAssertFalse(controller.panelAllowsKeyWindowForTesting)
            XCTAssertFalse(controller.panelCanBecomeKeyForTesting)

            let inputId = InteractionPromptCard.denyInlineInputId(for: pendingApproval.requestId)
            store.setInlineInputActive(id: inputId, active: true)
            controller.syncKeyWindowEligibilityForTesting()
            XCTAssertTrue(controller.panelAllowsKeyWindowForTesting)
            XCTAssertTrue(controller.panelCanBecomeKeyForTesting)

            store.isExpanded = false
            controller.syncKeyWindowEligibilityForTesting()
            XCTAssertFalse(controller.panelAllowsKeyWindowForTesting)
            XCTAssertFalse(controller.panelCanBecomeKeyForTesting)

            store.isExpanded = true
            store.setInlineInputActive(id: inputId, active: false)
            controller.syncKeyWindowEligibilityForTesting()
            XCTAssertFalse(controller.panelAllowsKeyWindowForTesting)
            XCTAssertFalse(controller.panelCanBecomeKeyForTesting)
        }

        // FloatingWindowPanelController
        do {
            let (store, _, _) = makeIsolatedStore()
            let suiteName = "TrackCSlimdownTests.floating.\(UUID().uuidString)"
            let defaults = UserDefaults(suiteName: suiteName)!
            defaults.removePersistentDomain(forName: suiteName)
            addTeardownBlock {
                defaults.removePersistentDomain(forName: suiteName)
            }
            store.setWindowFormFactor(.floatingWindow)
            let controller = FloatingWindowPanelController(store: store, userDefaults: defaults)
            addTeardownBlock {
                Task { @MainActor in
                    controller.hide()
                }
            }

            XCTAssertTrue(controller.panelBecomesKeyOnlyIfNeededForTesting)

            store.pendingInteractions = [pendingApproval]
            store.isFloatingWindowShaded = false
            controller.syncKeyWindowEligibilityForTesting()
            XCTAssertFalse(controller.panelAllowsKeyWindowForTesting)
            XCTAssertFalse(controller.panelCanBecomeKeyForTesting)

            let inputId = InteractionPromptCard.questionInlineInputId(for: pendingApproval.requestId)
            store.setInlineInputActive(id: inputId, active: true)
            controller.syncKeyWindowEligibilityForTesting()
            XCTAssertTrue(controller.panelAllowsKeyWindowForTesting)
            XCTAssertTrue(controller.panelCanBecomeKeyForTesting)

            store.isFloatingWindowShaded = true
            controller.syncKeyWindowEligibilityForTesting()
            XCTAssertFalse(controller.panelAllowsKeyWindowForTesting)
            XCTAssertFalse(controller.panelCanBecomeKeyForTesting)

            store.isFloatingWindowShaded = false
            store.setInlineInputActive(id: inputId, active: false)
            controller.syncKeyWindowEligibilityForTesting()
            XCTAssertFalse(controller.panelAllowsKeyWindowForTesting)
            XCTAssertFalse(controller.panelCanBecomeKeyForTesting)
        }
    }

    @MainActor
    func testInteractionPromptCardRendersApprovalAndQuestionOffscreenWithoutActivatingInlineInput() {
        let (store, _, _) = makeIsolatedStore()
        let nowMs = Date().timeIntervalSince1970 * 1000

        let approvalReq = InteractionRequest(
            requestId: "req-render-no-focus-approval",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-nf-1",
            cwd: "/tmp/vigil",
            projectName: "vigil",
            toolName: "Bash",
            createdAt: nowMs,
            expiresAt: nowMs + 120_000,
            command: "npm test",
            reason: "执行测试"
        )
        let questionReq = InteractionRequest(
            requestId: "req-render-no-focus-question",
            kind: .question,
            agentType: "claude-code",
            sessionId: "sess-nf-2",
            cwd: "/tmp/vigil",
            projectName: "vigil",
            createdAt: nowMs,
            expiresAt: nowMs + 120_000,
            questions: [
                InteractionQuestionItem(
                    question: "请选择下一步方案",
                    options: ["方案 A（推荐）", "方案 B"],
                    isMultiSelect: false
                )
            ]
        )

        for req in [approvalReq, questionReq] {
            let card = InteractionPromptCard(store: store, requests: [req])
                .frame(width: 440)
                .background(Color.black)
                .environment(store)
                .environment(\.colorScheme, .dark)
            let renderer = ImageRenderer(content: card)
            renderer.scale = 2.0
            XCTAssertNotNil(renderer.cgImage, "请求 \(req.requestId) 应能离屏渲染")
            XCTAssertFalse(
                store.isInlineInputActive,
                "请求 \(req.requestId) 挂载渲染时不应自动激活 inline input 抢夺焦点"
            )
        }
    }
}
