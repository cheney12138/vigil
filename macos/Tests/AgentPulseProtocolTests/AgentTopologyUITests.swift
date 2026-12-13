import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class AgentTopologyUITests: XCTestCase {

    // MARK: - Helpers

    private func makeNode(
        id: String,
        parentId: String? = nil,
        depth: Int = 0,
        kind: AgentTopologyNodeKind = .worker,
        label: String = "Node",
        status: AgentTopologyNodeStatus = .done,
        health: HealthLevel = .healthy,
        conflictingFiles: [String]? = nil,
        attribution: AgentTopologyNodeAttribution = AgentTopologyNodeAttribution(
            elapsedMs: 12_000,
            activeMs: 10_000,
            blockedMs: 2_000,
            durationShare: 0.25,
            isCriticalPath: false,
            isBottleneck: false
        ),
        reconciliation: SubagentReconciliationReport = SubagentReconciliationReport(
            verdict: .verifiedPass,
            summary: "已通过测试验证",
            claimedCompleted: true,
            mutatedSourceFiles: 1,
            verifyPassCount: 1,
            verifyFailCount: 0
        ),
        remediationPrompt: String? = nil
    ) -> AgentTopologyNode {
        AgentTopologyNode(
            id: id,
            parentId: parentId,
            depth: depth,
            kind: kind,
            sessionId: id,
            agentType: "pi",
            label: label,
            status: status,
            phase: .verifying,
            health: health,
            startedAt: 1_760_000_000_000,
            endedAt: 1_760_000_012_000,
            errorCount: 0,
            touchedFiles: ["src/a.ts"],
            conflictingFiles: conflictingFiles,
            attribution: attribution,
            reconciliation: reconciliation,
            remediationPrompt: remediationPrompt
        )
    }

    private func makeWave(
        isRunning: Bool = false,
        topology: AgentTopologyTree? = nil
    ) throws -> WorkWave {
        let base = WorkWave(
            id: "wave-m6-test",
            mode: .parallelWave,
            title: "多导联并行波次",
            summary: "测试摘要",
            decisionNote: nil,
            userPrompt: "执行多 Agent 协同改造",
            agentTypes: ["antigravity", "pi"],
            orchestratorAgentType: "antigravity",
            startedAt: 1_760_000_000_000,
            endedAt: isRunning ? nil : 1_760_000_060_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 2,
            health: .healthy,
            evidenceLevel: isRunning ? .runtimeProbed : .verifiedPass,
            actionCount: 10,
            mutationCount: 2,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: ["src/a.ts"],
            inspectedFiles: [],
            primarySessionId: "root-session",
            primaryTurnId: "turn-1",
            turnNumber: 1,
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
            deliveryReceipt: nil,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            multicaIssue: nil,
            hasAiNarrative: false,
            topology: topology
        )
        return base
    }

    // MARK: - 1. Full 3-Level AgentTopologyTree Decoding

    func testDecodesThreeLevelAgentTopologyTreeInsideWorkWave() throws {
        let json = """
        {
          "id": "wave-3level",
          "mode": "parallel_wave",
          "title": "重构多导联监控面板",
          "summary": "3 级拓扑完成",
          "userPrompt": "重构多导联监控面板",
          "agentTypes": ["antigravity", "pi"],
          "orchestratorAgentType": "antigravity",
          "startedAt": 1760000000000,
          "endedAt": 1760000180000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 3,
          "health": "watch",
          "evidenceLevel": "unverified_mutation",
          "actionCount": 24,
          "mutationCount": 4,
          "verifyPassCount": 2,
          "verifyFailCount": 1,
          "touchedFiles": ["src/main.ts"],
          "inspectedFiles": [],
          "primarySessionId": "orch-1",
          "dominantPhase": "verifying",
          "microSteps": [],
          "workers": [
            {
              "sessionId": "worker-1",
              "parentSessionId": "orch-1",
              "agentType": "pi",
              "role": "worker",
              "roleTitle": "UI 改造",
              "promptSnippet": "更新视图",
              "liveState": "idle",
              "isRunning": false,
              "health": "watch",
              "evidenceLevel": "unverified_mutation",
              "startedAt": 1760000010000,
              "actionCount": 8,
              "mutationCount": 2,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "microSteps": [],
              "touchedFiles": ["src/ui.ts"],
              "inspectedFiles": []
            }
          ],
          "topology": {
            "waveId": "wave-3level",
            "rootNodeId": "orch-1",
            "nodes": [
              {
                "id": "orch-1",
                "depth": 0,
                "kind": "orchestrator",
                "sessionId": "orch-1",
                "agentType": "antigravity",
                "label": "Antigravity 主控",
                "status": "done",
                "phase": "verifying",
                "health": "healthy",
                "startedAt": 1760000000000,
                "endedAt": 1760000180000,
                "errorCount": 0,
                "touchedFiles": [],
                "attribution": {
                  "elapsedMs": 180000,
                  "activeMs": 160000,
                  "blockedMs": 20000,
                  "durationShare": 1.0,
                  "totalTokens": 12000,
                  "tokenShare": 0.25,
                  "estimatedCostUsd": 0.12,
                  "costShare": 0.30,
                  "contextFillRatio": 0.42,
                  "isCriticalPath": true,
                  "isBottleneck": false
                },
                "reconciliation": {
                  "verdict": "verified_pass",
                  "summary": "主控完成总验证",
                  "claimedCompleted": true,
                  "mutatedSourceFiles": 0,
                  "verifyPassCount": 1,
                  "verifyFailCount": 0
                }
              },
              {
                "id": "worker-1",
                "parentId": "orch-1",
                "depth": 1,
                "kind": "worker",
                "sessionId": "worker-1",
                "agentType": "pi",
                "label": "UI 改造 Worker",
                "taskSnippet": "升级列表渲染",
                "status": "done",
                "phase": "mutating",
                "health": "watch",
                "startedAt": 1760000010000,
                "endedAt": 1760000120000,
                "errorCount": 1,
                "touchedFiles": ["src/ui.ts"],
                "conflictingFiles": ["src/shared.ts"],
                "attribution": {
                  "elapsedMs": 110000,
                  "activeMs": 95000,
                  "blockedMs": 15000,
                  "durationShare": 0.61,
                  "totalTokens": 28000,
                  "estimatedCostUsd": 0.24,
                  "isCriticalPath": true,
                  "isBottleneck": true,
                  "bottleneckReason": "占用关键路径 61% 时长"
                },
                "reconciliation": {
                  "verdict": "unverified_claim",
                  "summary": "改了 1 个源码文件但未运行验证",
                  "claimedCompleted": true,
                  "mutatedSourceFiles": 1,
                  "uncoveredStacks": ["swift"],
                  "verifyPassCount": 0,
                  "verifyFailCount": 0,
                  "verifiedByOrchestrator": true,
                  "citedFactIds": ["fact-101"],
                  "traceId": "trace-m6-1"
                },
                "remediationPrompt": "请针对 src/ui.ts 补充运行单元测试验证。"
              },
              {
                "id": "subagent:sub-2",
                "parentId": "worker-1",
                "depth": 2,
                "kind": "in_session_subagent",
                "agentType": "pi",
                "label": "类型检查子代理",
                "status": "stalled",
                "phase": "recovering",
                "health": "alert",
                "startedAt": 1760000040000,
                "errorCount": 2,
                "touchedFiles": ["src/shared.ts"],
                "conflictingFiles": ["src/shared.ts"],
                "stalledDetail": "等待构建锁超时 90s",
                "attribution": {
                  "elapsedMs": 90000,
                  "activeMs": 10000,
                  "blockedMs": 80000,
                  "durationShare": 0.50,
                  "isCriticalPath": true,
                  "isBottleneck": false
                },
                "reconciliation": {
                  "verdict": "failing_claim",
                  "summary": "构建检查仍存在 1 个失败",
                  "claimedCompleted": false,
                  "mutatedSourceFiles": 1,
                  "verifyPassCount": 0,
                  "verifyFailCount": 1,
                  "traceId": "trace-m6-2"
                },
                "remediationPrompt": "请检查构建锁冲突并重跑 typecheck。"
              }
            ],
            "summary": {
              "totalNodes": 3,
              "maxDepth": 2,
              "runningNodes": 0,
              "stalledNodes": 1,
              "discrepancyNodes": 2,
              "criticalPathNodeIds": ["orch-1", "worker-1", "subagent:sub-2"],
              "criticalPathMs": 180000,
              "bottleneckNodeId": "worker-1",
              "bottleneckSummary": "UI 改造 Worker 占用关键路径 61% 且存在文件撞车"
            }
          }
        }
        """

        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
        XCTAssertEqual(wave.workers.first?.parentSessionId, "orch-1")

        let topology = try XCTUnwrap(wave.topology)
        XCTAssertEqual(topology.waveId, "wave-3level")
        XCTAssertEqual(topology.rootNodeId, "orch-1")
        XCTAssertEqual(topology.nodes.count, 3)
        XCTAssertEqual(topology.summary.maxDepth, 2)
        XCTAssertEqual(topology.summary.stalledNodes, 1)
        XCTAssertEqual(topology.summary.discrepancyNodes, 2)
        XCTAssertEqual(topology.summary.bottleneckNodeId, "worker-1")

        let root = topology.nodes[0]
        XCTAssertEqual(root.depth, 0)
        XCTAssertEqual(root.kind, .orchestrator)
        XCTAssertTrue(root.attribution.isCriticalPath)

        let child = topology.nodes[1]
        XCTAssertEqual(child.depth, 1)
        XCTAssertEqual(child.parentId, "orch-1")
        XCTAssertEqual(child.conflictingFiles, ["src/shared.ts"])
        XCTAssertEqual(child.reconciliation.verdict, .unverifiedClaim)
        XCTAssertEqual(child.reconciliation.verifiedByOrchestrator, true)
        XCTAssertEqual(child.reconciliation.uncoveredStacks, ["swift"])
        XCTAssertEqual(child.reconciliation.citedFactIds, ["fact-101"])
        XCTAssertEqual(child.reconciliation.traceId, "trace-m6-1")
        XCTAssertEqual(child.remediationPrompt, "请针对 src/ui.ts 补充运行单元测试验证。")

        let grandchild = topology.nodes[2]
        XCTAssertEqual(grandchild.depth, 2)
        XCTAssertEqual(grandchild.parentId, "worker-1")
        XCTAssertEqual(grandchild.kind, .inSessionSubagent)
        XCTAssertEqual(grandchild.status, .stalled)
        XCTAssertEqual(grandchild.stalledDetail, "等待构建锁超时 90s")
        XCTAssertEqual(grandchild.reconciliation.verdict, .failingClaim)
    }

    // MARK: - 2. Backward Compatibility (Legacy JSON without topology / parentSessionId)

    func testDecodesLegacyWaveAndWorkerWithoutTopologyOrParentSessionId() throws {
        let json = """
        {
          "id": "wave-legacy",
          "mode": "parallel_wave",
          "title": "旧版波次",
          "summary": "完成",
          "userPrompt": "完成任务",
          "agentTypes": ["pi"],
          "startedAt": 1759260000000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "verified_pass",
          "actionCount": 3,
          "mutationCount": 1,
          "verifyPassCount": 1,
          "verifyFailCount": 0,
          "workers": [
            {
              "sessionId": "w-legacy",
              "agentType": "pi",
              "roleTitle": "旧版子任务",
              "promptSnippet": "旧版描述",
              "liveState": "idle",
              "isRunning": false,
              "health": "healthy",
              "evidenceLevel": "verified_pass",
              "startedAt": 1759260000000,
              "actionCount": 3,
              "mutationCount": 1,
              "verifyPassCount": 1,
              "verifyFailCount": 0,
              "microSteps": [],
              "touchedFiles": [],
              "inspectedFiles": []
            }
          ]
        }
        """

        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
        XCTAssertNil(wave.topology)
        XCTAssertEqual(wave.workers.count, 1)
        XCTAssertNil(wave.workers[0].parentSessionId)
        XCTAssertNil(WaveSubtasksSection.activeTopology(for: wave))
    }

    // MARK: - 3. Unknown Enum Raw Value Resilient Fallbacks

    func testUnknownTopologyEnumRawValuesDecodeToSafeFallbacks() throws {
        let json = """
        {
          "id": "node-future",
          "depth": 1,
          "kind": "future_remote_agent",
          "agentType": "pi",
          "label": "未来节点",
          "status": "future_paused_status",
          "phase": "verifying",
          "health": "healthy",
          "startedAt": 1760000000000,
          "errorCount": 0,
          "touchedFiles": [],
          "attribution": {
            "elapsedMs": 1000,
            "activeMs": 1000,
            "blockedMs": 0,
            "durationShare": 0.1,
            "isCriticalPath": false,
            "isBottleneck": false
          },
          "reconciliation": {
            "verdict": "future_verdict_v9",
            "summary": "未知状态",
            "claimedCompleted": false,
            "mutatedSourceFiles": 0,
            "verifyPassCount": 0,
            "verifyFailCount": 0
          }
        }
        """

        let node = try JSONDecoder().decode(AgentTopologyNode.self, from: Data(json.utf8))
        XCTAssertEqual(node.kind, .worker)
        XCTAssertEqual(node.status, .done)
        XCTAssertEqual(node.reconciliation.verdict, .unknown)
    }

    // MARK: - 4. activeTopology Threshold (< 2 vs >= 2 nodes)

    func testActiveTopologyRequiresAtLeastTwoNodes() throws {
        let nilWave = try makeWave(topology: nil)
        XCTAssertNil(WaveSubtasksSection.activeTopology(for: nilWave))

        let singleNodeTree = AgentTopologyTree(
            waveId: "w1",
            rootNodeId: "n0",
            nodes: [makeNode(id: "n0", depth: 0, kind: .orchestrator)],
            summary: AgentTopologySummary(totalNodes: 1)
        )
        let singleWave = try makeWave(topology: singleNodeTree)
        XCTAssertNil(WaveSubtasksSection.activeTopology(for: singleWave))

        let twoNodeTree = AgentTopologyTree(
            waveId: "w2",
            rootNodeId: "n0",
            nodes: [
                makeNode(id: "n0", depth: 0, kind: .orchestrator),
                makeNode(id: "n1", parentId: "n0", depth: 1, kind: .worker),
            ],
            summary: AgentTopologySummary(totalNodes: 2, maxDepth: 1)
        )
        let multiWave = try makeWave(topology: twoNodeTree)
        XCTAssertNotNil(WaveSubtasksSection.activeTopology(for: multiWave))
    }

    // MARK: - 5. Accordion Default Expansion Policy

    func testShouldAutoExpandTopologyRespectsHealthAndRunningState() {
        let healthySettled = AgentTopologyTree(
            waveId: "w1",
            rootNodeId: "n0",
            nodes: [
                makeNode(id: "n0", depth: 0, kind: .orchestrator),
                makeNode(id: "n1", parentId: "n0", depth: 1),
            ],
            summary: AgentTopologySummary(
                totalNodes: 2,
                maxDepth: 1,
                runningNodes: 0,
                stalledNodes: 0,
                discrepancyNodes: 0,
                bottleneckNodeId: nil
            )
        )
        // 子任务区无论运行中、卡住、未验真还是有拖慢，都默认收起，需用户手动点击展开
        XCTAssertFalse(WaveSubtasksSection.shouldAutoExpandTopology(healthySettled, waveIsRunning: false))
        XCTAssertFalse(WaveSubtasksSection.shouldAutoExpandTopology(healthySettled, waveIsRunning: true))

        let stalledTree = AgentTopologyTree(
            waveId: "w2",
            rootNodeId: "n0",
            nodes: healthySettled.nodes,
            summary: AgentTopologySummary(totalNodes: 2, maxDepth: 1, stalledNodes: 1)
        )
        XCTAssertFalse(WaveSubtasksSection.shouldAutoExpandTopology(stalledTree, waveIsRunning: false))

        let discrepancyTree = AgentTopologyTree(
            waveId: "w3",
            rootNodeId: "n0",
            nodes: healthySettled.nodes,
            summary: AgentTopologySummary(totalNodes: 2, maxDepth: 1, discrepancyNodes: 1)
        )
        XCTAssertFalse(WaveSubtasksSection.shouldAutoExpandTopology(discrepancyTree, waveIsRunning: false))

        let bottleneckTree = AgentTopologyTree(
            waveId: "w4",
            rootNodeId: "n0",
            nodes: healthySettled.nodes,
            summary: AgentTopologySummary(totalNodes: 2, maxDepth: 1, bottleneckNodeId: "n1")
        )
        XCTAssertFalse(WaveSubtasksSection.shouldAutoExpandTopology(bottleneckTree, waveIsRunning: false))

        // 代码改动默认收起；执行步骤仅在运行中默认展开，结束后默认收起
        XCTAssertFalse(WaveCodeChangesSection.defaultExpanded())
        XCTAssertTrue(WaveTimelineSection.defaultSectionExpanded(isWaveRunning: true))
        XCTAssertFalse(WaveTimelineSection.defaultSectionExpanded(isWaveRunning: false))
    }

    // MARK: - 6. shouldShowRemediationAction Policy

    func testShouldShowRemediationActionFiltersHealthyAndReadOnlyNodes() {
        let healthyWithPrompt = makeNode(
            id: "n-ok",
            status: .done,
            health: .healthy,
            reconciliation: SubagentReconciliationReport(verdict: .verifiedPass, summary: "ok"),
            remediationPrompt: "不应该显示"
        )
        XCTAssertFalse(WaveSubtasksSection.shouldShowRemediationAction(for: healthyWithPrompt))

        let readOnlyWithPrompt = makeNode(
            id: "n-ro",
            status: .done,
            health: .healthy,
            reconciliation: SubagentReconciliationReport(verdict: .readOnly, summary: "只读探索"),
            remediationPrompt: "不应该显示"
        )
        XCTAssertFalse(WaveSubtasksSection.shouldShowRemediationAction(for: readOnlyWithPrompt))

        let emptyPromptStalled = makeNode(
            id: "n-empty",
            status: .stalled,
            health: .alert,
            remediationPrompt: "   "
        )
        XCTAssertFalse(WaveSubtasksSection.shouldShowRemediationAction(for: emptyPromptStalled))

        let unverifiedWithPrompt = makeNode(
            id: "n-unverified",
            status: .done,
            health: .watch,
            reconciliation: SubagentReconciliationReport(verdict: .unverifiedClaim, summary: "未验真"),
            remediationPrompt: "请补跑验证命令"
        )
        XCTAssertTrue(WaveSubtasksSection.shouldShowRemediationAction(for: unverifiedWithPrompt))

        let conflictWithPrompt = makeNode(
            id: "n-conflict",
            status: .done,
            health: .healthy,
            conflictingFiles: ["src/a.ts"],
            remediationPrompt: "请解决文件撞车"
        )
        XCTAssertTrue(WaveSubtasksSection.shouldShowRemediationAction(for: conflictWithPrompt))
    }

    // MARK: - 7. Duration & Attribution Formatting

    func testDurationAndAttributionFormattingOmitsAbsentCostAndTokens() {
        XCTAssertEqual(WaveSubtasksSection.formatCompactTopologyDuration(0), "<1s")
        XCTAssertEqual(WaveSubtasksSection.formatCompactTopologyDuration(450), "<1s")
        XCTAssertEqual(WaveSubtasksSection.formatCompactTopologyDuration(45_000), "45s")
        XCTAssertEqual(WaveSubtasksSection.formatCompactTopologyDuration(192_000), "3m 12s")
        XCTAssertEqual(WaveSubtasksSection.formatCompactTopologyDuration(180_000), "3m")

        // Root node (depth 0) omits percentage share, omits cost/tokens when nil
        let rootAttr = AgentTopologyNodeAttribution(
            elapsedMs: 45_000,
            activeMs: 40_000,
            blockedMs: 5_000,
            durationShare: 1.0,
            totalTokens: nil,
            estimatedCostUsd: nil,
            isCriticalPath: true,
            isBottleneck: false
        )
        let rootBadge = WaveSubtasksSection.formatAttributionBadge(rootAttr, depth: 0)
        XCTAssertEqual(rootBadge, "45s")
        XCTAssertFalse(rootBadge.contains("$"))
        XCTAssertFalse(rootBadge.contains("K"))

        // Child node with >= 15% share and cost
        let childWithCost = AgentTopologyNodeAttribution(
            elapsedMs: 192_000,
            activeMs: 180_000,
            blockedMs: 12_000,
            durationShare: 0.62,
            totalTokens: 32_000,
            estimatedCostUsd: 0.18,
            isCriticalPath: true,
            isBottleneck: true
        )
        XCTAssertEqual(WaveSubtasksSection.formatAttributionBadge(childWithCost, depth: 1), "3m 12s · 62% · $0.18")

        // Child node with < 15% share and tokens only
        let childWithTokens = AgentTopologyNodeAttribution(
            elapsedMs: 12_000,
            activeMs: 12_000,
            blockedMs: 0,
            durationShare: 0.10,
            totalTokens: 14_200,
            estimatedCostUsd: nil,
            isCriticalPath: false,
            isBottleneck: false
        )
        XCTAssertEqual(WaveSubtasksSection.formatAttributionBadge(childWithTokens, depth: 1), "12s · 14K")
    }

    // MARK: - 8. Offscreen SwiftUI Rendering Smoke Test

    @MainActor
    func testTopologySectionRendersOffscreenWithoutCrash() throws {
        let tree = AgentTopologyTree(
            waveId: "wave-render",
            rootNodeId: "orch",
            nodes: [
                makeNode(id: "orch", depth: 0, kind: .orchestrator, label: "主控调度"),
                makeNode(
                    id: "w1",
                    parentId: "orch",
                    depth: 1,
                    kind: .worker,
                    label: "子任务 A",
                    status: .stalled,
                    health: .alert,
                    conflictingFiles: ["src/a.ts"],
                    attribution: AgentTopologyNodeAttribution(
                        elapsedMs: 95_000,
                        activeMs: 20_000,
                        blockedMs: 75_000,
                        durationShare: 0.72,
                        estimatedCostUsd: 0.09,
                        isCriticalPath: true,
                        isBottleneck: true,
                        bottleneckReason: "阻塞超过 75s"
                    ),
                    reconciliation: SubagentReconciliationReport(
                        verdict: .unverifiedClaim,
                        summary: "未验真修改",
                        claimedCompleted: true,
                        mutatedSourceFiles: 1,
                        verifyPassCount: 0,
                        verifyFailCount: 0,
                        verifiedByOrchestrator: false,
                        traceId: "trace-1"
                    ),
                    remediationPrompt: "请检查阻塞原因并补跑验证"
                ),
            ],
            summary: AgentTopologySummary(
                totalNodes: 2,
                maxDepth: 1,
                runningNodes: 0,
                stalledNodes: 1,
                discrepancyNodes: 1,
                criticalPathNodeIds: ["orch", "w1"],
                criticalPathMs: 95_000,
                bottleneckNodeId: "w1",
                bottleneckSummary: "子任务 A 阻塞超过 75s"
            )
        )
        let wave = try makeWave(isRunning: false, topology: tree)
        var expanded: Bool? = true
        let binding = Binding(get: { expanded }, set: { expanded = $0 })

        let view = WaveSubtasksSection(
            wave: wave,
            overrideExpanded: binding,
            onCopyRemediation: { _ in },
            traceDetailLookup: { _ in
                ImmuneTraceDetailDTO(
                    traceId: "trace-1",
                    ruleId: "m6_unverified_claim",
                    evidence: ImmuneTraceEvidenceDTO(summary: "子任务未运行测试", affectedFiles: ["src/a.ts"])
                )
            },
            traceFeedbackLookup: { _ in "none" },
            onFetchTraceDetail: { _ in },
            onSubmitTraceFeedback: { _, _ in }
        )
        .frame(width: 420)
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 420, height: 320)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 420)
        XCTAssertGreaterThan(host.fittingSize.height, 0)
    }
}
