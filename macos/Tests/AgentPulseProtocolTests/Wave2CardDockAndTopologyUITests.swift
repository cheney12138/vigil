import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class Wave2CardDockAndTopologyUITests: XCTestCase {
    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "Wave2CardDockAndTopologyUITests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func decodeWave(_ json: String) throws -> WorkWave {
        try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
    }

    private func makeStalledWave(
        supportsLiveSteering: Bool = true
    ) throws -> WorkWave {
        try decodeWave("""
        {
          "id": "w-stalled-2c",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1760000000000,
          "endedAt": 1760000066000,
          "title": "订详情页车站卡加打车入口",
          "summary": "订单正常 (直达，到站 SHH)。所以 galaxy 可能返回 null…",
          "health": "alert",
          "primarySessionId": "s-stalled",
          "agentTypes": ["pi"],
          "workers": [
            {
              "sessionId": "s-stalled",
              "agentType": "pi",
              "liveState": "stalled",
              "isHardStalled": true,
              "stageTitle": "执行 multica cargo",
              "stalledDetail": "multica cargo 已运行 1m 6s · CPU 0%"
            }
          ],
          "actionCount": 4,
          "codeChanges": [
            { "path": "OrderDetailController.java", "addedLines": 402, "removedLines": 1 }
          ],
          "activeGuardrail": {
            "code": "stalled",
            "severity": "red",
            "reason": "multica cargo 已运行 1m 6s · CPU 0%",
            "steeringPrompt": "中止该步并排查阻塞原因"
          },
          "handoffSummary": "已修改 1 个文件",
          "deliveryReceipt": {
            "verdict": "unverified_mutation",
            "summary": "改 1 源码 · 未跑编译/测试",
            "mutatedSourceFiles": 1,
            "followUpPrompt": "请补跑测试"
          },
          "checkpoint": {
            "checkpointId": "cp-1",
            "waveId": "w-stalled-2c",
            "status": "ready",
            "rollbackFileCount": 1,
            "rollbackFiles": ["OrderDetailController.java"]
          },
          "executionSurface": "headless_orchestrated",
          "steeringCapabilities": {
            "canSoftInject": \(supportsLiveSteering ? "true" : "false"),
            "canHardBrake": \(supportsLiveSteering ? "true" : "false")
          },
          "externalTask": {
            "provider": "multica",
            "issueId": "issue-2165",
            "identifier": "TRA-2165",
            "title": "订详情页车站卡加打车入口"
          }
        }
        """)
    }

    private func makeFinishedTopology() -> AgentTopologyTree {
        let root = AgentTopologyNode(
            id: "root",
            parentId: nil,
            depth: 0,
            kind: .orchestrator,
            agentType: "pi",
            label: "主控",
            status: .done,
            phase: .verifying,
            health: .healthy,
            startedAt: 0,
            endedAt: 410_000,
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: 410_000,
                durationShare: 1.0,
                estimatedCostUsd: 0.42,
                isCriticalPath: true,
                isBottleneck: false
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .verifiedPass,
                summary: "全部完成",
                claimedCompleted: true
            )
        )
        let reviewer = AgentTopologyNode(
            id: "child-reviewer",
            parentId: "root",
            depth: 1,
            kind: .worker,
            agentType: "pi",
            label: "并行 reviewer",
            status: .done,
            phase: .verifying,
            health: .watch,
            startedAt: 0,
            endedAt: 320_000,
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: 320_000,
                durationShare: 0.76,
                estimatedCostUsd: 0.14,
                isCriticalPath: true,
                isBottleneck: true,
                bottleneckReason: "耗时最长"
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .verifiedPass,
                summary: "已完成审查",
                claimedCompleted: true
            ),
            remediationPrompt: "拆分 reviewer 任务"
        )
        let tester = AgentTopologyNode(
            id: "child-tester",
            parentId: "root",
            depth: 1,
            kind: .worker,
            agentType: "pi",
            label: "并行 tester",
            status: .done,
            phase: .verifying,
            health: .healthy,
            startedAt: 0,
            endedAt: 100_000,
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: 100_000,
                durationShare: 0.24,
                estimatedCostUsd: 0.04,
                isCriticalPath: false,
                isBottleneck: false
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .verifiedPass,
                summary: "测试通过",
                claimedCompleted: true
            )
        )
        return AgentTopologyTree(
            waveId: "w-finished-topo",
            rootNodeId: "root",
            nodes: [root, reviewer, tester],
            summary: AgentTopologySummary(
                totalNodes: 3,
                maxDepth: 1
            )
        )
    }

    func testStalledWaveSuppressesSettledDeliveryReceiptAndKeepsBottomDockVisible() throws {
        let stalledSteerable = try makeStalledWave(supportsLiveSteering: true)
        let stalledNonSteerable = try makeStalledWave(supportsLiveSteering: false)

        XCTAssertEqual(WaveCard.resolveStatusKind(for: stalledSteerable), .stalled)
        // Bug 1 fix: stalled wave must NEVER report hasSettledDeliveryReceipt == true
        XCTAssertFalse(
            WaveCard.hasSettledDeliveryReceipt(
                for: stalledSteerable,
                kind: .stalled,
                activeDeliveryReceipt: stalledSteerable.deliveryReceipt,
                trimmedHandoffSummary: stalledSteerable.handoffSummary,
                hasVisibleCheckpointAction: true
            )
        )

        // Header `···` mystery trigger is permanently removed
        XCTAssertFalse(WaveCard.shouldShowMoreActionsTrigger(for: stalledSteerable))

        // Zone 4 Bottom Dock stays visible on stalled wave when live steering is supported
        XCTAssertTrue(WaveCard.shouldShowBottomCommandDock(for: stalledSteerable, kind: .stalled))
        XCTAssertTrue(WaveCard.shouldShowUnifiedLiveSteeringTriggers(for: stalledSteerable))

        // Stalled wave without live steering falls back to external rework dock if eligible
        XCTAssertTrue(WaveCard.shouldShowBottomCommandDock(for: stalledNonSteerable, kind: .stalled))

        // Copy never mentions `···`
        let presentation = WaveCard.resolveStalledAlertPresentation(
            guardrail: stalledSteerable.activeGuardrail!,
            wave: stalledSteerable,
            reason: "multica cargo 已运行 1m 6s · CPU 0%"
        )
        XCTAssertFalse((presentation.location ?? "").contains("···"))
        XCTAssertTrue((presentation.location ?? "").contains("底部"))
    }

    func testCodeChangesSectionTitleDistinguishesConfigDataAndCode() {
        let configOnly = [
            FileChangeSummary(path: "package.json", addedLines: 4, removedLines: 1),
            FileChangeSummary(path: "pom.xml", addedLines: 2, removedLines: 0),
        ]
        XCTAssertEqual(WaveCodeChangesSection.resolvedSectionTitle(for: configOnly), "配置与文件改动")

        let dataOnly = [
            FileChangeSummary(path: "flow_save_input.json", addedLines: 20, removedLines: 3),
            FileChangeSummary(path: "README.md", addedLines: 5, removedLines: 0),
        ]
        XCTAssertEqual(WaveCodeChangesSection.resolvedSectionTitle(for: dataOnly), "数据与文档改动")

        let mixed = [
            FileChangeSummary(path: "OrderService.java", addedLines: 10, removedLines: 2),
            FileChangeSummary(path: "flow_save_input.json", addedLines: 20, removedLines: 3),
        ]
        XCTAssertEqual(WaveCodeChangesSection.resolvedSectionTitle(for: mixed), "代码与文件改动")

        let sourceAndConfig = [
            FileChangeSummary(path: "OrderService.java", addedLines: 10, removedLines: 2),
            FileChangeSummary(path: "pom.xml", addedLines: 2, removedLines: 0),
        ]
        XCTAssertEqual(WaveCodeChangesSection.resolvedSectionTitle(for: sourceAndConfig), "代码改动")
    }

    func testFinishedTopologyNodeStripsBottleneckBadgeAndShareFromTail() {
        let topology = makeFinishedTopology()
        let reviewer = topology.nodes[1]
        let tester = topology.nodes[2]
        let runningReviewer = AgentTopologyNode(
            id: "child-reviewer-running",
            parentId: "root",
            depth: 1,
            kind: .worker,
            agentType: "pi",
            label: "并行 reviewer",
            status: .running,
            phase: .verifying,
            health: .watch,
            startedAt: 0,
            attribution: reviewer.attribution
        )

        // Running node in running wave may highlight bottleneck
        XCTAssertTrue(TopologyNodeVisuals.isWarning(runningReviewer, markedFalsePositive: false, waveIsRunning: true))
        XCTAssertEqual(
            TopologyNodeVisuals.shortStatusLabel(for: runningReviewer, markedFalsePositive: false, waveIsRunning: true),
            "拖慢"
        )
        XCTAssertNil(
            TopologyNodeVisuals.siblingDurationShareDetail(for: runningReviewer, in: [topology.nodes[0], runningReviewer, tester], waveIsRunning: true)
        )

        // Finished node (.done) strips warning even while wave is still running, and when wave finishes
        XCTAssertFalse(TopologyNodeVisuals.isWarning(reviewer, markedFalsePositive: false, waveIsRunning: true))
        XCTAssertFalse(TopologyNodeVisuals.isWarning(reviewer, markedFalsePositive: false, waveIsRunning: false))
        XCTAssertEqual(
            TopologyNodeVisuals.shortStatusLabel(for: reviewer, markedFalsePositive: false, waveIsRunning: false),
            "已完成"
        )
        XCTAssertEqual(
            TopologyNodeVisuals.motionMode(for: reviewer, markedFalsePositive: false, waveIsRunning: false),
            .still
        )

        // Clean row tail for finished node: duration + precise cost, NO percentage bar share
        XCTAssertEqual(
            WaveSubtasksSection.formatAttributionBadge(reviewer.attribution, depth: 1, isFinished: true),
            "5m 20s · $0.14"
        )

        // Neutral secondary text inside expanded detail view when >= 2 siblings
        XCTAssertEqual(
            TopologyNodeVisuals.siblingDurationShareDetail(for: reviewer, in: topology.nodes, waveIsRunning: false),
            "耗时占比 76%（最长分支）"
        )
        XCTAssertEqual(
            TopologyNodeVisuals.siblingDurationShareDetail(for: tester, in: topology.nodes, waveIsRunning: false),
            "耗时占比 24%"
        )
    }

    @MainActor
    func testCollapsedPillVisibleWorkspacesMatchesDisplayWorkspaces() {
        let store = PulseStore(userDefaults: makeIsolatedDefaults())
        XCTAssertEqual(
            CollapsedPillView.visibleWorkspaces(for: store).map(\.id),
            store.displayWorkspaces.map(\.id)
        )
    }

    @MainActor
    func testOffscreenRenderStalledWaveCardAndFinishedTopology() throws {
        let store = PulseStore(userDefaults: makeIsolatedDefaults())
        store.isExpanded = true
        store.visualExpanded = true
        let stalledWave = try makeStalledWave(supportsLiveSteering: true)
        let cardView = WaveCard(
            store: store,
            wave: stalledWave,
            isFocusCard: true
        )
        let host = NSHostingView(rootView: cardView.frame(width: 520))
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 0)

        let topoView = WaveTopologyDrilldownView(
            topology: makeFinishedTopology(),
            waveIsRunning: false,
            onBack: {}
        )
        let topoHost = NSHostingView(rootView: topoView.frame(width: 500))
        topoHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(topoHost.fittingSize.height, 0)
    }

    func testSettledWaveWithIncompletePlanStepsSurfacesWarningAndFollowUpPrompt() throws {
        let incompleteWave = try decodeWave("""
        {
          "id": "w-plan-6-7",
          "mode": "single_turn",
          "title": "订详情页车站卡加打车入口",
          "summary": "改 2 数据/文档",
          "userPrompt": "完成打车入口",
          "agentTypes": ["codex"],
          "startedAt": 1000,
          "endedAt": 5000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "watch",
          "evidenceLevel": "read_only",
          "actionCount": 6,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "s-plan",
          "workers": [],
          "planSteps": [
            { "title": "读规则并置进行中", "status": "done" },
            { "title": "前端打测试包与预览（流水线已终止）", "status": "pending" }
          ],
          "deliveryReceipt": {
            "verdict": "read_only",
            "summary": "改 2 数据/文档 · 无需编译验证",
            "mutatedSourceFiles": 0,
            "mutatedNonCodeFiles": 2,
            "verificationScope": "non_code_only"
          }
        }
        """)

        let summary = try XCTUnwrap(WaveCard.resolveIncompletePlanSummary(for: incompleteWave))
        XCTAssertEqual(summary.doneCount, 1)
        XCTAssertEqual(summary.totalCount, 2)
        XCTAssertEqual(summary.unfinishedCount, 1)
        XCTAssertEqual(summary.headline, "还有 1 项计划未完成（1/2）")
        XCTAssertEqual(summary.detailLine, "未完成：前端打测试包与预览（流水线已终止）")
        XCTAssertTrue(summary.followUpPrompt.contains("前端打测试包与预览（流水线已终止）"))

        // Skipped step on a settled wave must NOT pretend "all done" — surface amber skipped warning
        let skippedWave = try decodeWave("""
        {
          "id": "w-plan-skipped",
          "mode": "single_turn",
          "title": "含跳过项",
          "summary": "",
          "userPrompt": "完成",
          "agentTypes": ["codex"],
          "startedAt": 1000,
          "endedAt": 5000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "watch",
          "evidenceLevel": "read_only",
          "actionCount": 2,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "s-plan-2",
          "workers": [],
          "planSteps": [
            { "title": "步骤一", "status": "done" },
            { "title": "前端打测试包与预览（流水线已终止）", "status": "skipped" }
          ]
        }
        """)
        let skippedSummary = try XCTUnwrap(WaveCard.resolveIncompletePlanSummary(for: skippedWave))
        XCTAssertEqual(skippedSummary.skippedCount, 1)
        XCTAssertEqual(skippedSummary.headline, "有 1 项计划被跳过（1/2）")
        XCTAssertEqual(skippedSummary.detailLine, "已跳过：前端打测试包与预览（流水线已终止）")
        XCTAssertTrue(skippedSummary.followUpPrompt.contains("被跳过"))

        // Truly all done (2/2) -> nil (no warning)
        let allDoneWave = try decodeWave("""
        {
          "id": "w-plan-all-done",
          "mode": "single_turn",
          "title": "全部完成",
          "summary": "",
          "userPrompt": "完成",
          "agentTypes": ["codex"],
          "startedAt": 1000,
          "endedAt": 5000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "read_only",
          "actionCount": 2,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "s-plan-3",
          "workers": [],
          "planSteps": [
            { "title": "步骤一", "status": "done" },
            { "title": "步骤二", "status": "done" }
          ]
        }
        """)
        XCTAssertNil(WaveCard.resolveIncompletePlanSummary(for: allDoneWave))
    }

    @MainActor
    func testOptimisticSendReleasesInlineInputImmediatelyAndRestoresDraftOnFailure() throws {
        final class RawRecorder: @unchecked Sendable {
            private let lock = NSLock()
            private var lines: [String] = []
            func append(_ line: String) {
                lock.lock()
                lines.append(line)
                lock.unlock()
            }
            func last() -> String? {
                lock.lock()
                defer { lock.unlock() }
                return lines.last
            }
        }

        let client = PulseSocketClient(socketPath: "/tmp/wave2-optimistic-\(UUID().uuidString).sock")
        let recorder = RawRecorder()
        client.onSendRawJsonForTesting = { recorder.append($0) }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        // Toast & draft-recovery semantics
        XCTAssertEqual(WaveCard.optimisticSubmissionToast(isComment: false, attachmentCount: 0), "已发出，正在后台投递…")
        XCTAssertEqual(WaveCard.optimisticSubmissionToast(isComment: false, attachmentCount: 2), "已发出（含 2 张图），后台投递中…")
        XCTAssertEqual(WaveCard.optimisticSubmissionToast(isComment: true, attachmentCount: 0), "评论已提交，后台投递中…")
        XCTAssertEqual(WaveCard.optimisticSubmissionToast(isComment: true, attachmentCount: 1), "评论已提交（含 1 张图），后台投递中…")
        XCTAssertTrue(WaveCard.shouldRestoreDraftAfterFailure(currentText: "   ", currentAttachmentCount: 0))
        XCTAssertFalse(WaveCard.shouldRestoreDraftAfterFailure(currentText: "新草稿", currentAttachmentCount: 0))
        XCTAssertFalse(WaveCard.shouldRestoreDraftAfterFailure(currentText: "", currentAttachmentCount: 1))

        let waveId = "w-opt-1"
        let cwd = "/tmp/opt-repo"

        // 1. Soft steering releases inline input lock at 0ms while request is still in flight
        store.setInlineInputActive(id: "headless-\(waveId)", active: true)
        XCTAssertTrue(store.isInlineInputActive)

        var steerDraft = "先修测试"
        let steerSubmitted = steerDraft
        steerDraft = ""
        store.setInlineInputActive(id: "headless-\(waveId)", active: false)
        var steerResult: Bool?
        store.enqueueHeadlessSteering(
            cwd: cwd,
            sessionId: "sess-opt",
            mode: .softInject,
            message: steerSubmitted,
            attachments: ["/tmp/shot.png"],
            suppressOptimisticToast: true,
            onResult: { ok in
                steerResult = ok
                if !ok && WaveCard.shouldRestoreDraftAfterFailure(currentText: steerDraft, currentAttachmentCount: 0) {
                    steerDraft = steerSubmitted
                    store.showToast("插话投递失败，草稿已保留")
                }
            }
        )
        // suppressOptimisticToast prevents PulseStore from clobbering the view's toast
        XCTAssertNil(store.toastMessage)
        store.showToast(WaveCard.optimisticSubmissionToast(isComment: false, attachmentCount: 1))
        XCTAssertEqual(store.toastMessage, "已发出（含 1 张图），后台投递中…")
        XCTAssertFalse(store.isInlineInputActive)
        XCTAssertTrue(store.isSteeringBusy(cwd: cwd, sessionId: "sess-opt"))
        XCTAssertNil(steerResult)

        let steerRaw = try XCTUnwrap(recorder.last())
        let steerObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(steerRaw.utf8)) as? [String: Any])
        let steerReqId = try XCTUnwrap(steerObj["requestId"] as? String)
        store.handle(.headlessControlResult(HeadlessControlActionResult(
            requestId: steerReqId,
            action: "steer_enqueue",
            cwd: cwd,
            ok: false,
            summary: "失败",
            error: "daemon rejected",
            ts: 0
        )))
        XCTAssertEqual(steerResult, false)
        XCTAssertEqual(steerDraft, "先修测试")
        XCTAssertEqual(store.toastMessage, "插话投递失败，草稿已保留")
        XCTAssertFalse(store.isSteeringBusy(cwd: cwd, sessionId: "sess-opt"))

        // 2. Follow-up comment releases inline input lock at 0ms and does NOT overwrite a newer draft on failure
        store.setInlineInputActive(id: "headless-\(waveId)", active: true)
        var commentDraft = "补充返工要求"
        let commentSubmitted = commentDraft
        commentDraft = ""
        store.setInlineInputActive(id: "headless-\(waveId)", active: false)
        var commentResult: Bool?
        store.postOrchestratorComment(
            provider: "multica",
            issueId: "issue-opt",
            cwd: cwd,
            content: commentSubmitted,
            onResult: { ok in
                commentResult = ok
                if !ok && WaveCard.shouldRestoreDraftAfterFailure(currentText: commentDraft, currentAttachmentCount: 0) {
                    commentDraft = commentSubmitted
                    store.showToast("评论发送失败，草稿已保留")
                }
            }
        )
        XCTAssertFalse(store.isInlineInputActive)
        XCTAssertTrue(store.headlessControlBusyCwds.contains(cwd))

        // Simulate user typing a brand-new draft before the failed ACK arrives
        commentDraft = "用户正在输入的新评论"
        let commentRaw = try XCTUnwrap(recorder.last())
        let commentObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(commentRaw.utf8)) as? [String: Any])
        let commentReqId = try XCTUnwrap(commentObj["requestId"] as? String)
        store.handle(.headlessControlResult(HeadlessControlActionResult(
            requestId: commentReqId,
            action: "orchestrator_post_comment",
            cwd: cwd,
            ok: false,
            summary: "失败",
            error: "timeout",
            ts: 0
        )))
        XCTAssertEqual(commentResult, false)
        XCTAssertEqual(commentDraft, "用户正在输入的新评论")
        XCTAssertFalse(store.headlessControlBusyCwds.contains(cwd))
    }
}
