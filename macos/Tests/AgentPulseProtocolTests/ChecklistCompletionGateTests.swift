import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class ChecklistCompletionGateTests: XCTestCase {
    private func makeIsolatedDefaults() -> UserDefaults {
        let suite = "vigil.checklist.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    private func makeSampleAudit(
        isGateViolated: Bool = true,
        droppedCount: Int = 1,
        waivedCount: Int = 0,
        failedCount: Int = 0
    ) -> ChecklistCompletionAudit {
        let items: [ChecklistLedgerItemDTO] = [
            ChecklistLedgerItemDTO(
                itemId: "norm:11111111",
                title: "重构路由与中间件",
                rawStatus: "done",
                confirmation: "confirmed_done"
            ),
            ChecklistLedgerItemDTO(
                itemId: "norm:22222222",
                title: "迁移数据库脚本",
                rawStatus: "dropped",
                confirmation: isGateViolated ? "unconfirmed" : "waived",
                droppedReason: "removed_in_update"
            ),
            ChecklistLedgerItemDTO(
                itemId: "norm:33333333",
                title: "补齐集成单测",
                rawStatus: "skipped",
                confirmation: isGateViolated ? "unconfirmed" : "waived"
            ),
        ]
        return ChecklistCompletionAudit(
            highWaterTotal: 3,
            resolvedCount: isGateViolated ? 1 : 3,
            unresolvedCount: isGateViolated ? 2 : 0,
            unfinishedCount: 0,
            failedCount: isGateViolated ? failedCount : 0,
            unconfirmedSkippedCount: isGateViolated ? 1 : 0,
            droppedCount: isGateViolated ? droppedCount : 0,
            waivedCount: waivedCount,
            autoBlockCount: 1,
            isGateViolated: isGateViolated,
            items: items,
            summary: isGateViolated
                ? "声明 3 项任务仅结案 1 项（1 项被移除、1 项未确认跳过）"
                : "清单已结案 3/3（含 2 项人工豁免）",
            followUpPrompt: isGateViolated ? "请补齐被移除与未确认跳过项" : nil,
            traceId: "trace-checklist-1"
        )
    }

    private func makeWave(audit: ChecklistCompletionAudit?) -> WorkWave {
        WorkWave(
            id: "wave-cl-1",
            mode: .singleTurn,
            title: "完成重构任务",
            summary: "已完成路由修改",
            decisionNote: nil,
            userPrompt: "完成 3 步重构",
            agentTypes: ["antigravity"],
            orchestratorAgentType: nil,
            startedAt: 1_798_000_000_000,
            endedAt: 1_798_000_060_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: (audit?.isGateViolated == true) ? .alert : .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 4,
            mutationCount: 2,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: ["src/router.ts"],
            inspectedFiles: [],
            primarySessionId: "sess-cl-1",
            primaryTurnId: "turn-2",
            turnNumber: 2,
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
            planSteps: [
                PlanStepItem(title: "重构路由与中间件", status: "done"),
                PlanStepItem(title: "迁移数据库脚本", status: "pending"),
                PlanStepItem(title: "补齐集成单测", status: "skipped"),
            ],
            deliveryReceipt: nil,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: nil,
            checklistAudit: audit
        )
    }

    func testChecklistAuditAndWaiveIpcEncodeDecodeRoundTrip() throws {
        let clientMsg = IpcClientMessage.checklistWaive(
            requestId: "req-cl-1",
            sessionId: "sess-cl-1",
            waveId: "wave-cl-1",
            itemIds: ["norm:22222222"],
            waiveAll: false,
            note: "已确认跳过"
        )
        let encoded = try JSONEncoder().encode(clientMsg)
        let rawObj = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(rawObj["type"] as? String, "checklist_waive")
        XCTAssertEqual(rawObj["sessionId"] as? String, "sess-cl-1")
        XCTAssertEqual(rawObj["itemIds"] as? [String], ["norm:22222222"])
        XCTAssertEqual(rawObj["note"] as? String, "已确认跳过")

        let serverJson = """
        {
          "type": "checklist_waive_result",
          "requestId": "req-cl-1",
          "ok": true,
          "sessionId": "sess-cl-1",
          "waivedCount": 2,
          "message": "已豁免 2 项并结案",
          "ts": 1798000080000
        }
        """
        let decoded = try JSONDecoder().decode(IpcServerMessage.self, from: Data(serverJson.utf8))
        guard case let .checklistWaiveResult(reqId, ok, sessionId, waivedCount, message) = decoded else {
            return XCTFail("Expected checklistWaiveResult")
        }
        XCTAssertEqual(reqId, "req-cl-1")
        XCTAssertTrue(ok)
        XCTAssertEqual(sessionId, "sess-cl-1")
        XCTAssertEqual(waivedCount, 2)
        XCTAssertEqual(message, "已豁免 2 项并结案")
    }

    @MainActor
    func testChecklistViolationDrivesRedAlertPeekAndIncompleteSummaryAndClearsAfterWaive() {
        // Unfinished / dropped items without hard failure stay amber (matching card ⚠️ & domain watch), never false red alert
        let violatedWave = makeWave(audit: makeSampleAudit(isGateViolated: true, failedCount: 0))
        XCTAssertFalse(violatedWave.hasVisibleRedAlert())
        XCTAssertTrue(violatedWave.hasVisibleAmberAlert)

        // Genuine failed plan step escalates to red alert
        let failedWave = makeWave(audit: makeSampleAudit(isGateViolated: true, failedCount: 1))
        XCTAssertTrue(failedWave.hasVisibleRedAlert())
        XCTAssertFalse(failedWave.hasVisibleAmberAlert)

        let summary = WaveCard.resolveIncompletePlanSummary(for: violatedWave)
        XCTAssertNotNil(summary)
        XCTAssertTrue(summary?.isGateViolated == true)
        XCTAssertEqual(summary?.droppedCount, 1)
        XCTAssertEqual(summary?.autoBlockCount, 1)
        XCTAssertEqual(summary?.followUpPrompt, "请补齐被移除与未确认跳过项")
        XCTAssertTrue(summary?.headline.contains("有 1 项计划被删去（1/3）") == true)
        XCTAssertTrue(summary?.headline.contains("已自动打回 1 次") == true)
        XCTAssertEqual(summary?.detailLine, "已删去：迁移数据库脚本 等 2 项")

        let peekSubtitle = CompletionPeekFormatter.formatSubtitle(wave: violatedWave)
        XCTAssertTrue(peekSubtitle.contains("还有 2 项计划未完成"))
        XCTAssertTrue(peekSubtitle.contains("含 1 项已删去"))

        // After user waives all unresolved items -> amber/red alerts & incomplete summary vanish
        let waivedWave = makeWave(audit: makeSampleAudit(isGateViolated: false, droppedCount: 0, waivedCount: 2))
        XCTAssertFalse(waivedWave.hasVisibleRedAlert())
        XCTAssertFalse(waivedWave.hasVisibleAmberAlert)
        XCTAssertNil(WaveCard.resolveIncompletePlanSummary(for: waivedWave))

        // Collapsed status bar uses truthful copy for unfinished plan vs real anomaly
        XCTAssertEqual(
            CollapsedStatusSnapshot.resolvedStatusSummaryText(
                isConnected: true,
                hasActiveFileConflict: false,
                isAlerting: false,
                isWaitingUser: false,
                alivePendingCount: 0,
                isWatching: true,
                isBusy: false,
                workerCount: 0,
                hasIncompletePlanWatchOnly: true
            ),
            "有计划未完成"
        )
        XCTAssertEqual(
            CollapsedStatusSnapshot.resolvedStatusSummaryText(
                isConnected: true,
                hasActiveFileConflict: false,
                isAlerting: true,
                isWaitingUser: false,
                alivePendingCount: 0,
                isWatching: false,
                isBusy: false,
                workerCount: 0
            ),
            "存在异常告警"
        )
    }

    private final class SendLineRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        func append(_ line: String) {
            lock.lock()
            lines.append(line)
            lock.unlock()
        }
        var snapshot: [String] {
            lock.lock()
            defer { lock.unlock() }
            return lines
        }
    }

    func testIncompletePlanSummaryUsesPlainCopyForMixedAndFailedStates() {
        let mixed = WaveCard.IncompletePlanSummary(
            doneCount: 1,
            totalCount: 3,
            failedCount: 0,
            skippedCount: 0,
            droppedCount: 1,
            autoBlockCount: 0,
            isGateViolated: true,
            unfinishedTitles: ["迁移数据库脚本", "补齐集成单测"]
        )
        XCTAssertEqual(mixed.headline, "还有 2 项计划未完成（1/3 · 含 1 项已删去）")
        XCTAssertEqual(mixed.detailLine, "未完成：迁移数据库脚本 等 2 项")
        XCTAssertTrue(mixed.followUpPrompt.contains("未完成"))
        XCTAssertTrue(mixed.followUpPrompt.contains("已删去"))
        XCTAssertFalse(mixed.followUpPrompt.contains("未结案"))
        XCTAssertFalse(mixed.followUpPrompt.contains("被移除"))

        let failed = WaveCard.IncompletePlanSummary(
            doneCount: 1,
            totalCount: 3,
            failedCount: 1,
            skippedCount: 0,
            droppedCount: 0,
            autoBlockCount: 0,
            isGateViolated: true,
            unfinishedTitles: ["跑通单测"]
        )
        XCTAssertEqual(failed.headline, "计划有 1 项失败（1/3）")
    }

    @MainActor
    func testPulseStoreWaiveChecklistSendsIpcAndOffscreenViewsRenderCleanly() {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-cl-\(UUID().uuidString).sock")
        let recorder = SendLineRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(client: client, userDefaults: defaults)

        store.waiveChecklist(sessionId: "sess-cl-1", waveId: "wave-cl-1", waiveAll: true)
        let sentLines = recorder.snapshot
        XCTAssertEqual(sentLines.count, 1)
        XCTAssertTrue(sentLines[0].contains("\"checklist_waive\""))
        XCTAssertTrue(sentLines[0].contains("\"waiveAll\":true"))

        let audit = makeSampleAudit(isGateViolated: true)
        let section = WavePlanStepsSection(
            steps: [],
            checklistAudit: audit,
            isWaveRunning: false,
            isExpanded: .constant(true),
            onWaiveItem: { _ in }
        )
        .frame(width: 480)
        .environment(\.colorScheme, .dark)
        let host1 = NSHostingView(rootView: section)
        host1.frame = NSRect(x: 0, y: 0, width: 480, height: 180)
        host1.layoutSubtreeIfNeeded()
        XCTAssertEqual(host1.frame.width, 480)

        let strip = DeliveryReceiptStrip(
            receipt: nil,
            onCopyFollowUp: { _ in },
            onAcknowledge: {},
            incompletePlanHeadline: "有 1 项计划被删去（1/3）",
            incompletePlanDetail: "已删去：迁移数据库脚本 等 2 项",
            incompletePlanFollowUpPrompt: "请补齐未完成项",
            incompletePlanHasFailed: false,
            incompletePlanIsGateViolated: true,
            onWaiveChecklist: {}
        )
        .frame(width: 480)
        .environment(\.colorScheme, .dark)
        let host2 = NSHostingView(rootView: strip)
        host2.frame = NSRect(x: 0, y: 0, width: 480, height: 120)
        host2.layoutSubtreeIfNeeded()
        XCTAssertEqual(host2.frame.width, 480)
    }
}
