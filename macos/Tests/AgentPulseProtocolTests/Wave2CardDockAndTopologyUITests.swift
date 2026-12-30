import AppKit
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

    @MainActor
    func testNativePromptTextFieldHidesPlaceholderDuringIMEMarkedText() throws {
        struct ProbeHost: View {
            @State var draft = ""
            let placeholder = "输入新要求，下次调工具自动插入…"

            var body: some View {
                TextField(
                    "",
                    text: $draft,
                    prompt: Text(placeholder)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundColor(PulsePalette.metaText)
                )
                .labelsHidden()
                .accessibilityLabel(placeholder)
                .textFieldStyle(.plain)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .frame(width: 280, height: 24, alignment: .leading)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
            }
        }

        func firstTextField(in view: NSView) -> NSTextField? {
            if let tf = view as? NSTextField { return tf }
            for sub in view.subviews {
                if let found = firstTextField(in: sub) { return found }
            }
            return nil
        }

        func nonBlackPixelCount(in view: NSView, minXFraction: CGFloat) -> Int {
            view.layoutSubtreeIfNeeded()
            let bounds = view.bounds
            guard let rep = view.bitmapImageRepForCachingDisplay(in: bounds) else { return 0 }
            view.cacheDisplay(in: bounds, to: rep)
            let startX = Int(CGFloat(rep.pixelsWide) * minXFraction)
            var count = 0
            for y in 0..<rep.pixelsHigh {
                for x in startX..<rep.pixelsWide {
                    guard let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB) else { continue }
                    if c.redComponent > 0.08 || c.greenComponent > 0.08 || c.blueComponent > 0.08 {
                        count += 1
                    }
                }
            }
            return count
        }

        let hosting = NSHostingView(rootView: ProbeHost())
        hosting.frame = NSRect(x: 0, y: 0, width: 280, height: 24)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 280, height: 24),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = hosting
        window.orderFrontRegardless()
        defer { window.orderOut(nil) }

        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        hosting.layoutSubtreeIfNeeded()

        let textField = try XCTUnwrap(firstTextField(in: hosting))
        let placeholderText = textField.placeholderAttributedString?.string ?? textField.placeholderString
        XCTAssertEqual(placeholderText, "输入新要求，下次调工具自动插入…")

        // Before IME composition: under darkAqua (locked on Notch/Floating panels), placeholder renders clearly on black.
        let rightHalfBefore = nonBlackPixelCount(in: hosting, minXFraction: 0.35)
        XCTAssertGreaterThan(rightHalfBefore, 10, "暗色面板下空输入框应清晰渲染原生 placeholder")

        // Focus field and enter IME marked-text composition ("d" with underline, uncommitted).
        XCTAssertTrue(window.makeFirstResponder(textField))
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        let editor = try XCTUnwrap(textField.currentEditor() as? NSTextView)
        editor.setMarkedText(
            "d",
            selectedRange: NSRange(location: 1, length: 0),
            replacementRange: NSRange(location: NSNotFound, length: 0)
        )
        XCTAssertTrue(editor.hasMarkedText())
        XCTAssertEqual(editor.string, "d")

        RunLoop.main.run(until: Date().addingTimeInterval(0.03))
        hosting.displayIfNeeded()

        // During IME marked text: native placeholder must disappear so right half is empty.
        let rightHalfDuringIME = nonBlackPixelCount(in: hosting, minXFraction: 0.35)
        XCTAssertEqual(rightHalfDuringIME, 0, "输入法预输入阶段 placeholder 应立即消失，不能与预输入文本重叠")
    }

    func testInlineDockTextFieldsUseNativePromptInsteadOfEmptyOverlay() throws {
        let testFileURL = URL(fileURLWithPath: #filePath)
        let macosRoot = testFileURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let guardedFiles = [
            "Sources/AgentPulseNotch/Views/WaveCardView.swift",
            "Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift",
        ]
        for relPath in guardedFiles {
            let content = try String(contentsOf: macosRoot.appendingPathComponent(relPath), encoding: .utf8)
            XCTAssertFalse(
                content.contains("TextField(\"\", text:"),
                "\(relPath) 不得使用单行 TextField(\"\", text:) + ZStack 手动叠 placeholder，否则中文输入法预输入阶段无法隐藏；请改用原生 TextField(\"\", text:, prompt:)"
            )
        }
        for panelRelPath in [
            "Sources/AgentPulseNotch/Window/NotchPanelController.swift",
            "Sources/AgentPulseNotch/Window/FloatingWindowPanelController.swift",
        ] {
            let content = try String(contentsOf: macosRoot.appendingPathComponent(panelRelPath), encoding: .utf8)
            XCTAssertTrue(
                content.contains("panel.appearance = NSAppearance(named: .darkAqua)"),
                "\(panelRelPath) 必须锁定 panel.appearance = NSAppearance(named: .darkAqua)，否则浅色系统下原生 TextField prompt 会回落为黑字"
            )
        }
    }

    func testReadableWaveTextStripsChineseBoilerplateWithoutHarmingBusinessPrefixes() {
        XCTAssertEqual(
            readableWaveText("## 完成。本次运行摘要：\n- 已修复登录态回调"),
            "已修复登录态回调"
        )
        XCTAssertEqual(
            readableWaveText("本次运行摘要：已更新单测"),
            "已更新单测"
        )
        XCTAssertNil(readableWaveText("完成。本次运行摘要："))
        XCTAssertEqual(readableWaveText("#include <stdio.h>"), "#include <stdio.h>")
        // 保留带真实业务主语的前缀，避免过度剥离
        XCTAssertEqual(readableWaveText("收件箱：未读 3 条消息"), "收件箱：未读 3 条消息")
        XCTAssertEqual(readableWaveText("摘要：v2 方案待评审"), "摘要：v2 方案待评审")
    }

    func testCompactNodeTitleStripsSharedParentPrefixOnlyAtSeparatorBoundaries() {
        // 1. 共享分隔符前缀：正确剥离公共父前缀
        XCTAssertEqual(
            ExternalTaskRequirementStrip.compactNodeTitle(
                "占座优化-登录引导优化C端部分｜前端开发",
                parentTitle: "占座优化-登录引导优化C端部分"
            ),
            "前端开发"
        )
        XCTAssertEqual(
            ExternalTaskRequirementStrip.compactNodeTitle(
                "占座优化-登录引导优化-前端改造",
                parentTitle: "占座优化-登录引导优化-整体方案"
            ),
            "前端改造"
        )
        // 2. 父子完全一致：绝不剥空（15 字超长则仅按 14 字兜底截断）
        XCTAssertEqual(
            ExternalTaskRequirementStrip.compactNodeTitle(
                "研发：占座优化-登录引导优化C端部分",
                parentTitle: "占座优化-登录引导优化C端部分"
            ),
            "占座优化-登录引导优化C端部…"
        )
        // 3. 无分隔符紧接：不从词中误切
        XCTAssertEqual(
            ExternalTaskRequirementStrip.compactNodeTitle(
                "占座优化方案",
                parentTitle: "占座优化"
            ),
            "占座优化方案"
        )
        // 4. 仅剩 1 字后缀：保留原标题避免信息丢失
        XCTAssertEqual(
            ExternalTaskRequirementStrip.compactNodeTitle(
                "占座优化 - A",
                parentTitle: "占座优化"
            ),
            "占座优化 - A"
        )
    }

    func testSettledHeaderSummaryCandidateAndParentWaveSubtitleAvoidVerboseTruncation() throws {
        // 短单行摘要允许内嵌头部；长摘要或多行摘要交由 WaveConclusionSection 完整展示
        XCTAssertEqual(
            WaveCard.settledHeaderSummaryCandidate(
                rawSummary: "本次运行摘要：已修登录回调并通过单测",
                headlineText: "修登录回调",
                hasSubtasks: false
            ),
            "已修登录回调并通过单测"
        )
        XCTAssertNil(
            WaveCard.settledHeaderSummaryCandidate(
                rawSummary: "完成。本次运行摘要：- 收件箱：TRA-2165 转达 owner 16:40 的话“前后端在走上线流程并补充联调记录”",
                headlineText: "打车券新增点位",
                hasSubtasks: false
            )
        )
        XCTAssertNil(
            WaveCard.settledHeaderSummaryCandidate(
                rawSummary: "第一行结论\n第二行详情",
                headlineText: "任务",
                hasSubtasks: false
            )
        )

        // 父任务空闲健康态不再把长 summary 塞进总览抬头；运行态也不回落长 summary
        let settledParent = try decodeWave("""
        {
          "id": "w-parent-settled",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1760000000000,
          "endedAt": 1760000060000,
          "title": "打车券新增点位",
          "summary": "完成。本次运行摘要：- 收件箱：很长的一段协调记录",
          "health": "healthy",
          "primarySessionId": "s-parent",
          "agentTypes": ["pi"],
          "workers": []
        }
        """)
        XCTAssertNil(ExternalTaskOverviewTreeModel.parentWaveSubtitle(for: settledParent))

        let runningParent = try decodeWave("""
        {
          "id": "w-parent-running",
          "mode": "single_turn",
          "isRunning": true,
          "startedAt": 1760000000000,
          "title": "打车券新增点位",
          "summary": "很长的历史摘要不应该出现在运行中抬头",
          "currentStepLabel": "派发子任务",
          "health": "healthy",
          "primarySessionId": "s-parent-run",
          "agentTypes": ["pi"],
          "workers": []
        }
        """)
        XCTAssertEqual(ExternalTaskOverviewTreeModel.parentWaveSubtitle(for: runningParent), "派发子任务")

        let alertParent = try decodeWave("""
        {
          "id": "w-parent-alert",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1760000000000,
          "endedAt": 1760000060000,
          "title": "打车券新增点位",
          "summary": "兜底异常摘要",
          "activeAlertBanner": "上游接口 502 超时",
          "health": "alert",
          "primarySessionId": "s-parent-alert",
          "agentTypes": ["pi"],
          "workers": []
        }
        """)
        XCTAssertEqual(ExternalTaskOverviewTreeModel.parentWaveSubtitle(for: alertParent), "上游接口 502 超时")
        XCTAssertEqual(ExternalTaskOverviewTreeModel.parentWaveAlertHelp(for: alertParent), "上游接口 502 超时")

        // DAG 底部 Inspector 合并占比指标：避免单独占一整行
        XCTAssertEqual(
            TopologyNodeVisuals.compactInspectorMetricBadge(
                baseMetric: "2m 56s · 1.5M",
                shareDetail: "耗时占比 33%（最长分支）"
            ),
            "2m 56s · 占 33% · 1.5M"
        )
        XCTAssertEqual(
            TopologyNodeVisuals.compactInspectorMetricBadge(
                baseMetric: "42s",
                shareDetail: nil
            ),
            "42s"
        )
    }

    func testShouldRouteRunningAlertToDockSteering() {
        XCTAssertTrue(
            WaveCard.shouldRouteRunningAlertToDockSteering(
                isRunning: true,
                supportsLiveSteering: true
            )
        )
        XCTAssertFalse(
            WaveCard.shouldRouteRunningAlertToDockSteering(
                isRunning: true,
                supportsLiveSteering: false
            )
        )
        XCTAssertFalse(
            WaveCard.shouldRouteRunningAlertToDockSteering(
                isRunning: false,
                supportsLiveSteering: true
            )
        )
        XCTAssertFalse(
            WaveCard.shouldRouteRunningAlertToDockSteering(
                isRunning: false,
                supportsLiveSteering: false
            )
        )
    }

    func testWorkspaceSummaryDecodesStalePiBeacon() throws {
        let staleJSON = """
        {
          "id": "ws-stale-pi",
          "projectName": "agentBuild",
          "cwd": "/tmp/agentBuild",
          "stalePiBeacon": true
        }
        """
        let staleWorkspace = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(staleJSON.utf8))
        XCTAssertEqual(staleWorkspace.stalePiBeacon, true)
        XCTAssertTrue(staleWorkspace.hasStalePiBeacon)

        let legacyJSON = """
        {
          "id": "ws-legacy",
          "projectName": "agentBuild",
          "cwd": "/tmp/agentBuild"
        }
        """
        let legacyWorkspace = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacyWorkspace.stalePiBeacon)
        XCTAssertFalse(legacyWorkspace.hasStalePiBeacon)
    }

    @MainActor
    func testPulseStoreDismissesAndClearsStalePiBeaconHintOnRecovery() {
        let store = PulseStore(userDefaults: makeIsolatedDefaults())
        let staleWorkspace = WorkspaceSummary(
            id: "ws-pi",
            projectName: "agentBuild",
            cwd: "/tmp/agentBuild",
            stalePiBeacon: true
        )
        store.applySnapshot(sessions: [], workspaces: [staleWorkspace])
        XCTAssertFalse(store.isStalePiBeaconHintDismissed(workspaceId: "ws-pi"))

        store.dismissStalePiBeaconHint(workspaceId: "ws-pi")
        XCTAssertTrue(store.isStalePiBeaconHintDismissed(workspaceId: "ws-pi"))

        // 快照仍为 stale 时保持暂隐
        store.applySnapshot(sessions: [], workspaces: [staleWorkspace])
        XCTAssertTrue(store.isStalePiBeaconHintDismissed(workspaceId: "ws-pi"))

        // /reload 恢复后（stalePiBeacon != true）自动清除暂隐记录
        let recoveredWorkspace = WorkspaceSummary(
            id: "ws-pi",
            projectName: "agentBuild",
            cwd: "/tmp/agentBuild",
            stalePiBeacon: false
        )
        store.applySnapshot(sessions: [], workspaces: [recoveredWorkspace])
        XCTAssertFalse(store.isStalePiBeaconHintDismissed(workspaceId: "ws-pi"))

        // 再次变旧时不会沿用旧的暂隐状态
        store.applySnapshot(sessions: [], workspaces: [staleWorkspace])
        XCTAssertFalse(store.isStalePiBeaconHintDismissed(workspaceId: "ws-pi"))
    }

    @MainActor
    func testStalePiBeaconHintPredicateAndOffscreenRender() throws {
        let staleWorkspace = WorkspaceSummary(
            id: "ws-stale-render",
            projectName: "agentBuild",
            cwd: "/tmp/agentBuild",
            stalePiBeacon: true
        )
        let freshWorkspace = WorkspaceSummary(
            id: "ws-fresh-render",
            projectName: "agentBuild",
            cwd: "/tmp/agentBuild",
            stalePiBeacon: false
        )

        XCTAssertTrue(
            WaveCard.shouldShowStalePiBeaconHint(
                workspace: staleWorkspace,
                isFocusCard: true,
                isDismissed: false
            )
        )
        XCTAssertFalse(
            WaveCard.shouldShowStalePiBeaconHint(
                workspace: staleWorkspace,
                isFocusCard: false,
                isDismissed: false
            )
        )
        XCTAssertFalse(
            WaveCard.shouldShowStalePiBeaconHint(
                workspace: staleWorkspace,
                isFocusCard: true,
                isDismissed: true
            )
        )
        XCTAssertFalse(
            WaveCard.shouldShowStalePiBeaconHint(
                workspace: freshWorkspace,
                isFocusCard: true,
                isDismissed: false
            )
        )
        XCTAssertFalse(
            WaveCard.shouldShowStalePiBeaconHint(
                workspace: nil,
                isFocusCard: true,
                isDismissed: false
            )
        )

        let wave = try decodeWave("""
        {
          "id": "w-stale-pi-render",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1760000000000,
          "endedAt": 1760000010000,
          "title": "检查旧版插件提醒渲染",
          "summary": "已完成",
          "health": "healthy",
          "primarySessionId": "s-stale-pi",
          "agentTypes": ["pi"]
        }
        """)
        let workspaceWithWave = WorkspaceSummary(
            id: "ws-stale-render",
            projectName: "agentBuild",
            cwd: "/tmp/agentBuild",
            primarySessionId: "s-stale-pi",
            waves: [wave],
            stalePiBeacon: true
        )
        let store = PulseStore(userDefaults: makeIsolatedDefaults())
        store.isExpanded = true
        store.visualExpanded = true
        store.applySnapshot(sessions: [], workspaces: [workspaceWithWave])

        let cardView = WaveCard(
            store: store,
            wave: wave,
            isFocusCard: true
        )
        let host = NSHostingView(rootView: cardView.frame(width: 520))
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 0)
    }

    @MainActor
    func testStitchCv3ComposerDockAndMultiLineCopyableSummaryOffscreenRender() throws {
        let runningWave = try decodeWave("""
        {
          "id": "w-cv3-running",
          "mode": "single_turn",
          "isRunning": true,
          "startedAt": 1760000000000,
          "agentTypes": ["claude_code"],
          "primarySessionId": "s-cv3-running",
          "liveProgressNote": "正在分支 feat/cv3-dynamic-island 上更新 WaveCardView.swift（参考提交 a1b2c3d）并同步清理 `dockCircularSendButton` 与 `SchemeATelemetryTilesRow` 的交互接线。",
          "codeChanges": [
            { "path": "macos/Sources/AgentPulseNotch/Views/WaveCardView.swift", "addedLines": 42, "removedLines": 18 }
          ],
          "executionSurface": "headless_orchestrated",
          "steeringCapabilities": {
            "canSoftInject": true,
            "canHardBrake": true
          }
        }
        """)

        let settledExternalWave = try decodeWave("""
        {
          "id": "w-cv3-settled",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1760000000000,
          "endedAt": 1760000045000,
          "title": "升级灵动岛 C-v3 视觉体系",
          "summary": "已合入 feat/cv3-dynamic-island\\n- 更新 WaveCardView.swift 的底栏胶囊切换器与 24×24 圆形发送按钮\\n- 校验提交 6b21b0a 与 `InlineCopyableText` 点击复制行为",
          "health": "healthy",
          "agentTypes": ["codex"],
          "primarySessionId": "s-cv3-settled",
          "codeChanges": [
            { "path": "macos/Sources/AgentPulseNotch/Views/WaveCardView.swift", "addedLines": 42, "removedLines": 18 }
          ],
          "executionSurface": "headless_orchestrated",
          "externalTask": {
            "provider": "multica",
            "issueId": "issue-cv3",
            "identifier": "TRA-3001",
            "title": "升级灵动岛 C-v3 视觉体系"
          }
        }
        """)

        let workspace = WorkspaceSummary(
            id: "ws-cv3",
            projectName: "agentBuild",
            cwd: "/tmp/agentBuild",
            primarySessionId: "s-cv3-running",
            waves: [runningWave, settledExternalWave]
        )
        let store = PulseStore(userDefaults: makeIsolatedDefaults())
        store.isExpanded = true
        store.visualExpanded = true
        store.applySnapshot(sessions: [], workspaces: [workspace])

        let runningHost = NSHostingView(
            rootView: WaveCard(store: store, wave: runningWave, isFocusCard: true).frame(width: 580)
        )
        runningHost.layoutSubtreeIfNeeded()
        XCTAssertTrue(runningHost.fittingSize.height.isFinite)
        XCTAssertGreaterThan(runningHost.fittingSize.height, 0)

        let settledHost = NSHostingView(
            rootView: WaveCard(store: store, wave: settledExternalWave, isFocusCard: true).frame(width: 580)
        )
        settledHost.layoutSubtreeIfNeeded()
        XCTAssertTrue(settledHost.fittingSize.height.isFinite)
        XCTAssertGreaterThan(settledHost.fittingSize.height, 0)
    }
}
