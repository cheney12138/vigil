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
        taskSnippet: String? = nil,
        status: AgentTopologyNodeStatus = .done,
        health: HealthLevel = .healthy,
        conflictingFiles: [String]? = nil,
        stalledDetail: String? = nil,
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
            taskSnippet: taskSnippet,
            status: status,
            phase: .verifying,
            health: health,
            startedAt: 1_760_000_000_000,
            endedAt: 1_760_000_012_000,
            errorCount: 0,
            touchedFiles: ["src/a.ts"],
            conflictingFiles: conflictingFiles,
            stalledDetail: stalledDetail,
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
            externalTask: nil,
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

        // Silk Horizon：代码改动与执行步骤默认收起（运行中收为单行活体轨道，点击展开历史）
        XCTAssertFalse(WaveCodeChangesSection.defaultExpanded())
        XCTAssertFalse(WaveTimelineSection.defaultSectionExpanded(isWaveRunning: true))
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
        XCTAssertEqual(WaveSubtasksSection.formatAttributionBadge(childWithCost, depth: 1), "3m 12s · 62% · $0.2")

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

    // MARK: - 9. 方案 C：少量直显与唯一异常提取策略

    func testShouldInlineSmallRunningPolicy() {
        let oneChildRunning = AgentTopologyTree(
            waveId: "w-1c",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator, status: .running),
                makeNode(id: "c1", parentId: "root", depth: 1, status: .running),
            ],
            summary: AgentTopologySummary(totalNodes: 2, maxDepth: 1, runningNodes: 1)
        )
        XCTAssertTrue(WaveSubtasksSection.shouldInlineSmallRunning(oneChildRunning, waveIsRunning: true))
        XCTAssertFalse(WaveSubtasksSection.shouldInlineSmallRunning(oneChildRunning, waveIsRunning: false))

        let twoChildrenRunning = AgentTopologyTree(
            waveId: "w-2c",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator, status: .running),
                makeNode(id: "c1", parentId: "root", depth: 1, status: .running),
                makeNode(id: "c2", parentId: "root", depth: 1, status: .done),
            ],
            summary: AgentTopologySummary(totalNodes: 3, maxDepth: 1, runningNodes: 1)
        )
        XCTAssertTrue(WaveSubtasksSection.shouldInlineSmallRunning(twoChildrenRunning, waveIsRunning: true))
        XCTAssertFalse(WaveSubtasksSection.shouldInlineSmallRunning(twoChildrenRunning, waveIsRunning: false))

        let threeChildrenRunning = AgentTopologyTree(
            waveId: "w-3c",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator, status: .running),
                makeNode(id: "c1", parentId: "root", depth: 1, status: .running),
                makeNode(id: "c2", parentId: "root", depth: 1, status: .running),
                makeNode(id: "c3", parentId: "root", depth: 1, status: .running),
            ],
            summary: AgentTopologySummary(totalNodes: 4, maxDepth: 1, runningNodes: 3)
        )
        XCTAssertFalse(WaveSubtasksSection.shouldInlineSmallRunning(threeChildrenRunning, waveIsRunning: true))

        let nestedRunning = AgentTopologyTree(
            waveId: "w-nested",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator, status: .running),
                makeNode(id: "c1", parentId: "root", depth: 1, status: .running),
                makeNode(id: "g1", parentId: "c1", depth: 2, kind: .inSessionSubagent, status: .running),
            ],
            summary: AgentTopologySummary(totalNodes: 3, maxDepth: 2, runningNodes: 2)
        )
        XCTAssertFalse(WaveSubtasksSection.shouldInlineSmallRunning(nestedRunning, waveIsRunning: true))

        let staleSummaryNested = AgentTopologyTree(
            waveId: "w-stale-nested",
            rootNodeId: "root",
            nodes: nestedRunning.nodes,
            summary: AgentTopologySummary(totalNodes: 3, maxDepth: 1, runningNodes: 2)
        )
        XCTAssertFalse(WaveSubtasksSection.shouldInlineSmallRunning(staleSummaryNested, waveIsRunning: true))
    }

    func testPrimaryAnomalyNodePriorityAndShapeTag() {
        let healthyTree = AgentTopologyTree(
            waveId: "w-ok",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator, status: .done),
                makeNode(id: "c1", parentId: "root", depth: 1, status: .done),
                makeNode(id: "c2", parentId: "root", depth: 1, status: .running),
            ],
            summary: AgentTopologySummary(totalNodes: 3, maxDepth: 1)
        )
        XCTAssertNil(WaveSubtasksSection.primaryAnomalyNode(in: healthyTree))
        XCTAssertEqual(WaveSubtasksSection.formatTopologyShapeTag(healthyTree), "1→2")

        let waitingNode = makeNode(id: "w-wait", parentId: "root", depth: 1, status: .waitingUser)
        let bottleneckNode = makeNode(
            id: "w-slow",
            parentId: "root",
            depth: 1,
            status: .slow,
            attribution: AgentTopologyNodeAttribution(elapsedMs: 60_000, durationShare: 0.7, isCriticalPath: true, isBottleneck: true)
        )
        let unverifiedNode = makeNode(
            id: "w-unver",
            parentId: "root",
            depth: 1,
            status: .done,
            reconciliation: SubagentReconciliationReport(verdict: .unverifiedClaim, summary: "未运行测试")
        )
        let conflictNode = makeNode(
            id: "w-conf",
            parentId: "root",
            depth: 1,
            status: .done,
            conflictingFiles: ["ProtocolModels.swift"]
        )

        let tier4Only = AgentTopologyTree(
            waveId: "t4",
            rootNodeId: "root",
            nodes: [makeNode(id: "root", depth: 0, kind: .orchestrator), waitingNode],
            summary: AgentTopologySummary(totalNodes: 2, maxDepth: 1)
        )
        XCTAssertEqual(WaveSubtasksSection.primaryAnomalyNode(in: tier4Only)?.id, "w-wait")

        let tier3Wins = AgentTopologyTree(
            waveId: "t3",
            rootNodeId: "root",
            nodes: [makeNode(id: "root", depth: 0, kind: .orchestrator), waitingNode, bottleneckNode],
            summary: AgentTopologySummary(totalNodes: 3, maxDepth: 1)
        )
        XCTAssertEqual(WaveSubtasksSection.primaryAnomalyNode(in: tier3Wins)?.id, "w-slow")

        let tier2Wins = AgentTopologyTree(
            waveId: "t2",
            rootNodeId: "root",
            nodes: [makeNode(id: "root", depth: 0, kind: .orchestrator), bottleneckNode, unverifiedNode],
            summary: AgentTopologySummary(totalNodes: 3, maxDepth: 1)
        )
        XCTAssertEqual(WaveSubtasksSection.primaryAnomalyNode(in: tier2Wins)?.id, "w-unver")

        let tier1Wins = AgentTopologyTree(
            waveId: "t1",
            rootNodeId: "root",
            nodes: [makeNode(id: "root", depth: 0, kind: .orchestrator), unverifiedNode, bottleneckNode, conflictNode],
            summary: AgentTopologySummary(totalNodes: 4, maxDepth: 2)
        )
        XCTAssertEqual(WaveSubtasksSection.primaryAnomalyNode(in: tier1Wins)?.id, "w-conf")
        XCTAssertEqual(WaveSubtasksSection.formatTopologyShapeTag(tier1Wins), "1→3 嵌套")
    }

    // MARK: - 10. 紧凑树连续竖干与末节点几何计算

    func testComputeTreeLineSpecsForThreeLevelNestedTree() {
        let critAttr = AgentTopologyNodeAttribution(elapsedMs: 30_000, durationShare: 0.6, isCriticalPath: true, isBottleneck: false)
        let normAttr = AgentTopologyNodeAttribution(elapsedMs: 12_000, durationShare: 0.2, isCriticalPath: false, isBottleneck: false)
        let nodes = [
            makeNode(id: "root", parentId: nil, depth: 0, kind: .orchestrator, attribution: critAttr),
            makeNode(id: "c1", parentId: "root", depth: 1, kind: .worker, attribution: critAttr),
            makeNode(id: "g1", parentId: "c1", depth: 2, kind: .inSessionSubagent, attribution: critAttr),
            makeNode(id: "gg1", parentId: "g1", depth: 3, kind: .inSessionSubagent, attribution: normAttr),
            makeNode(id: "g2", parentId: "c1", depth: 2, kind: .inSessionSubagent, attribution: normAttr),
            makeNode(id: "c2", parentId: "root", depth: 1, kind: .worker, attribution: normAttr),
        ]

        let specs = TopologyTreeLineSpec.computeTreeLineSpecs(for: nodes)
        XCTAssertEqual(specs.count, nodes.count)

        let byId = Dictionary(uniqueKeysWithValues: specs.map { ($0.nodeId, $0) })
        XCTAssertEqual(byId["root"]?.depth, 0)
        XCTAssertEqual(byId["root"]?.continuingAncestorDepths, [])
        XCTAssertEqual(byId["root"]?.isCriticalEdge, false)

        // c1 有后续同级 c2 → isLastSibling = false
        XCTAssertEqual(byId["c1"]?.isLastSibling, false)
        XCTAssertEqual(byId["c1"]?.continuingAncestorDepths, [])
        XCTAssertEqual(byId["c1"]?.isCriticalEdge, true)

        // g1 有后续同级 g2，且祖先 c1 也有后续同级 c2 → continuing = [1], isLastSibling = false
        XCTAssertEqual(byId["g1"]?.isLastSibling, false)
        XCTAssertEqual(byId["g1"]?.continuingAncestorDepths, [1])
        XCTAssertEqual(byId["g1"]?.isCriticalEdge, true)

        // gg1 是 g1 唯一子节点，祖先 c1(1) 与 g1(2) 都有后续同级 → continuing = [1, 2], isLastSibling = true
        XCTAssertEqual(byId["gg1"]?.isLastSibling, true)
        XCTAssertEqual(byId["gg1"]?.continuingAncestorDepths, [1, 2])
        XCTAssertEqual(byId["gg1"]?.isCriticalEdge, false)

        // g2 是 c1 最后一个子节点 → isLastSibling = true，但祖先 c1(1) 仍在延续 → continuing = [1]
        XCTAssertEqual(byId["g2"]?.isLastSibling, true)
        XCTAssertEqual(byId["g2"]?.continuingAncestorDepths, [1])

        // c2 是 root 最后一个子节点 → isLastSibling = true, continuing = []
        XCTAssertEqual(byId["c2"]?.isLastSibling, true)
        XCTAssertEqual(byId["c2"]?.continuingAncestorDepths, [])
    }

    // MARK: - 11. DAG 分层布局与无重叠连线校验

    func testComputeDagLayoutTwoAndThreeLevelsHaveNoOverlaps() {
        let twoLevel = AgentTopologyTree(
            waveId: "dag-2",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator),
                makeNode(id: "c1", parentId: "root", depth: 1),
                makeNode(id: "c2", parentId: "root", depth: 1),
            ],
            summary: AgentTopologySummary(totalNodes: 3, maxDepth: 1)
        )
        let layout2 = TopologyDagLayout.computeDagLayout(for: twoLevel, availableWidth: 468)
        XCTAssertEqual(layout2.nodes.count, 3)
        XCTAssertEqual(layout2.edges.count, 2)
        assertDagLayoutNonOverlapping(layout2)

        let threeLevel = AgentTopologyTree(
            waveId: "dag-3",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator),
                makeNode(id: "c1", parentId: "root", depth: 1),
                makeNode(id: "c2", parentId: "root", depth: 1),
                makeNode(id: "c3", parentId: "root", depth: 1),
                makeNode(id: "g1", parentId: "c2", depth: 2, kind: .inSessionSubagent),
                makeNode(id: "g2", parentId: "c2", depth: 2, kind: .inSessionSubagent),
            ],
            summary: AgentTopologySummary(totalNodes: 6, maxDepth: 2)
        )
        let layout3 = TopologyDagLayout.computeDagLayout(for: threeLevel, availableWidth: 468)
        XCTAssertEqual(layout3.nodes.count, 6)
        XCTAssertEqual(layout3.edges.count, 5)
        assertDagLayoutNonOverlapping(layout3)

        let rootFrame = try! XCTUnwrap(layout3.nodes.first(where: { $0.id == "root" })?.frame)
        let childFrame = try! XCTUnwrap(layout3.nodes.first(where: { $0.id == "c2" })?.frame)
        let grandFrame = try! XCTUnwrap(layout3.nodes.first(where: { $0.id == "g1" })?.frame)
        XCTAssertLessThan(rootFrame.maxX, childFrame.minX)
        XCTAssertLessThan(childFrame.maxX, grandFrame.minX)
    }

    private func assertDagLayoutNonOverlapping(_ layout: TopologyDagLayout) {
        for i in 0..<layout.nodes.count {
            let f1 = layout.nodes[i].frame
            XCTAssertGreaterThan(f1.width, 0)
            XCTAssertGreaterThan(f1.height, 0)
            XCTAssertGreaterThanOrEqual(f1.minX, 0)
            XCTAssertGreaterThanOrEqual(f1.minY, 0)
            XCTAssertLessThanOrEqual(f1.maxX, layout.contentSize.width + 0.5)
            XCTAssertLessThanOrEqual(f1.maxY, layout.contentSize.height + 0.5)
            for j in (i + 1)..<layout.nodes.count {
                XCTAssertFalse(f1.intersects(layout.nodes[j].frame), "DAG 节点 \(layout.nodes[i].id) 与 \(layout.nodes[j].id) 发生重叠")
            }
        }
        for edge in layout.edges {
            XCTAssertLessThanOrEqual(edge.startPoint.x, edge.endPoint.x)
        }
    }

    // MARK: - 12. 方案 C 三态主卡与双模式切面离屏渲染校验

    @MainActor
    func testWaveSubtasksSectionThreeMainCardStatesAndDrilldownModesRenderOffscreen() throws {
        // 1) 少量运行中直显（1→2 运行中，无嵌套）
        let smallRunningTree = AgentTopologyTree(
            waveId: "w-small",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator, label: "主控", status: .running),
                makeNode(id: "s1", parentId: "root", depth: 1, label: "TS 收口", status: .running),
                makeNode(id: "s2", parentId: "root", depth: 1, label: "Swift 切面", status: .running),
            ],
            summary: AgentTopologySummary(totalNodes: 3, maxDepth: 1, runningNodes: 2)
        )
        let smallWave = try makeWave(isRunning: true, topology: smallRunningTree)

        // 2) 嵌套 + 异常置顶（自动收口为点阵 + 1 行置顶异常）
        let nestedAnomalyTree = AgentTopologyTree(
            waveId: "w-nested-anom",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator, label: "主控", status: .running),
                makeNode(id: "c1", parentId: "root", depth: 1, label: "TS 改造", status: .done),
                makeNode(
                    id: "c2",
                    parentId: "root",
                    depth: 1,
                    label: "Swift 协议",
                    status: .slow,
                    health: .watch,
                    conflictingFiles: ["ProtocolModels.swift"],
                    attribution: AgentTopologyNodeAttribution(
                        elapsedMs: 138_000,
                        durationShare: 0.64,
                        totalTokens: 92_000,
                        estimatedCostUsd: 0.18,
                        isCriticalPath: true,
                        isBottleneck: true,
                        bottleneckReason: "占关键路径 64% 且撞车 ProtocolModels.swift"
                    ),
                    reconciliation: SubagentReconciliationReport(
                        verdict: .unverifiedClaim,
                        summary: "未运行 swift test",
                        traceId: "trace-anom"
                    ),
                    remediationPrompt: "请补跑 swift test 确认无冲突"
                ),
                makeNode(id: "g1", parentId: "c2", depth: 2, kind: .inSessionSubagent, label: "子验证", status: .running),
            ],
            summary: AgentTopologySummary(totalNodes: 4, maxDepth: 2, runningNodes: 1, discrepancyNodes: 1, bottleneckNodeId: "c2")
        )
        let nestedWave = try makeWave(isRunning: true, topology: nestedAnomalyTree)

        // 3) 全健康收口（极简 1 行）
        let healthySettledTree = AgentTopologyTree(
            waveId: "w-healthy",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator, label: "主控", status: .done),
                makeNode(id: "h1", parentId: "root", depth: 1, label: "测试 1", status: .done),
                makeNode(id: "h2", parentId: "root", depth: 1, label: "测试 2", status: .done),
                makeNode(id: "h3", parentId: "root", depth: 1, label: "测试 3", status: .done),
            ],
            summary: AgentTopologySummary(totalNodes: 4, maxDepth: 1)
        )
        let healthyWave = try makeWave(isRunning: false, topology: healthySettledTree)

        var expanded: Bool? = nil
        let binding = Binding(get: { expanded }, set: { expanded = $0 })

        func measureSubtasksHeight(_ wave: WorkWave) -> CGFloat {
            let view = WaveSubtasksSection(
                wave: wave,
                overrideExpanded: binding,
                onCopyRemediation: { _ in },
                onOpenTopologyDrilldown: { _ in }
            )
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

            let host = NSHostingView(rootView: view)
            host.frame = NSRect(x: 0, y: 0, width: 460, height: 320)
            host.layoutSubtreeIfNeeded()
            return host.fittingSize.height
        }

        let smallHeight = measureSubtasksHeight(smallWave)
        let anomalyHeight = measureSubtasksHeight(nestedWave)
        let healthyHeight = measureSubtasksHeight(healthyWave)
        XCTAssertGreaterThan(healthyHeight, 0)
        XCTAssertGreaterThan(smallHeight, healthyHeight)
        XCTAssertGreaterThan(anomalyHeight, healthyHeight)

        // 4) 岛内原地切面（紧凑树 & DAG 脉络）
        for mode in [TopologyDrilldownMode.tree, TopologyDrilldownMode.dag] {
            let drilldown = WaveTopologyDrilldownView(
                topology: nestedAnomalyTree,
                waveIsRunning: true,
                initialFocusNodeId: "c2",
                initialMode: mode,
                onBack: {},
                onCopyRemediation: { _ in },
                traceDetailLookup: { _ in
                    ImmuneTraceDetailDTO(
                        traceId: "trace-anom",
                        ruleId: "unverified_mutation",
                        evidence: ImmuneTraceEvidenceDTO(summary: "改动 3 个 Swift 文件未验真", affectedFiles: ["ProtocolModels.swift"])
                    )
                },
                traceFeedbackLookup: { _ in "none" },
                onFetchTraceDetail: { _ in },
                onSubmitTraceFeedback: { _, _ in }
            )
            .frame(width: 468)
            .padding(12)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

            let host = NSHostingView(rootView: drilldown)
            host.frame = NSRect(x: 0, y: 0, width: 492, height: 420)
            host.layoutSubtreeIfNeeded()
            XCTAssertGreaterThan(host.fittingSize.height, 80, "Mode \(mode.rawValue) should render non-empty height")
        }
    }

    func testTopologyDrilldownViewCompliesWithMacOS26AndButtonHygiene() throws {
        let macosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let drilldownURL = macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/WaveTopologyDrilldownView.swift")
        let source = try String(contentsOf: drilldownURL, encoding: .utf8)
        let codeLines = source
            .components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")

        for forbidden in [".blur(", ".compositingGroup()", ".transition(.move(edge: .top))", "matchedGeometryEffect", ".popover(", "Menu("] {
            XCTAssertFalse(codeLines.contains(forbidden), "WaveTopologyDrilldownView 不得包含禁用 API \(forbidden)")
        }
        XCTAssertTrue(codeLines.contains(".buttonStyle(.plain)"))
        XCTAssertTrue(codeLines.contains(".focusable(false)"))
        XCTAssertTrue(codeLines.contains(".focusEffectDisabled()"))
        XCTAssertTrue(codeLines.contains("accessibilityReduceMotion"))
    }

    // MARK: - 13. 高并发（12+ 并发 / 深层嵌套）3 条防崩护栏回归测试

    func testHighConcurrencyBucketSummaryNeverDropsEleventhStalledNode() {
        XCTAssertFalse(WaveSubtasksSection.shouldUseBucketSummary(for: 6))
        XCTAssertTrue(WaveSubtasksSection.shouldUseBucketSummary(for: 7))
        XCTAssertTrue(WaveSubtasksSection.shouldUseBucketSummary(for: 12))

        var children: [AgentTopologyNode] = (1...10).map { idx in
            makeNode(
                id: "done-\(idx)",
                parentId: "root",
                depth: 1,
                label: "健康子任务 \(idx)",
                status: .done,
                health: .healthy
            )
        }
        let stalledEleventh = makeNode(
            id: "node-11-stalled",
            parentId: "root",
            depth: 1,
            label: "第 11 个卡住节点",
            status: .stalled,
            health: .alert,
            stalledDetail: "等待子锁超时"
        )
        let runningTwelfth = makeNode(
            id: "node-12-running",
            parentId: "root",
            depth: 1,
            label: "第 12 个运行中节点",
            status: .running,
            health: .healthy
        )
        children.append(stalledEleventh)
        children.append(runningTwelfth)

        let summary = WaveSubtasksSection.summarizeNodeBuckets(for: children)
        XCTAssertEqual(summary, WaveSubtasksSection.TopologyBucketSummary(anomalyCount: 1, runningCount: 1, doneCount: 10))

        // 非异常 slow / waitingUser 归入运行中；被标记误报的 unverifiedClaim 归入完成
        let slowNonBottleneck = makeNode(
            id: "slow-ok",
            parentId: "root",
            depth: 1,
            status: .slow,
            health: .watch,
            attribution: AgentTopologyNodeAttribution(elapsedMs: 20_000, isBottleneck: false)
        )
        let falsePositiveNode = makeNode(
            id: "fp-done",
            parentId: "root",
            depth: 1,
            status: .done,
            health: .watch,
            reconciliation: SubagentReconciliationReport(verdict: .unverifiedClaim, summary: "误报", traceId: "trace-fp")
        )
        let mixedSummary = WaveSubtasksSection.summarizeNodeBuckets(
            for: [slowNonBottleneck, falsePositiveNode],
            traceFeedbackLookup: { $0 == "trace-fp" ? "false_positive" : nil }
        )
        XCTAssertEqual(mixedSummary, WaveSubtasksSection.TopologyBucketSummary(anomalyCount: 0, runningCount: 1, doneCount: 1))
    }

    func testHighConcurrencyDagAggregatesHealthyLeavesAndCapsScrollHeight() {
        XCTAssertEqual(WaveTopologyDrilldownView.dagMaxScrollHeight, 268)
        XCTAssertEqual(TopologyDagLayout.dagMaxScrollHeight, 268)

        var nodes: [AgentTopologyNode] = [
            makeNode(
                id: "root",
                depth: 0,
                kind: .orchestrator,
                label: "主控",
                status: .running,
                attribution: AgentTopologyNodeAttribution(elapsedMs: 120_000, durationShare: 1.0, isCriticalPath: true)
            )
        ]
        for idx in 1...10 {
            nodes.append(
                makeNode(
                    id: "h-\(idx)",
                    parentId: "root",
                    depth: 1,
                    label: "完成子任务 \(idx)",
                    status: .done,
                    health: .healthy,
                    attribution: AgentTopologyNodeAttribution(
                        elapsedMs: Double(8_000 + idx * 1_000),
                        durationShare: 0.08,
                        totalTokens: 5_000,
                        isCriticalPath: false,
                        isBottleneck: false
                    )
                )
            )
        }
        nodes.append(
            makeNode(
                id: "stalled-11",
                parentId: "root",
                depth: 1,
                label: "卡住节点 11",
                status: .stalled,
                health: .alert,
                attribution: AgentTopologyNodeAttribution(elapsedMs: 95_000, durationShare: 0.79, isCriticalPath: true)
            )
        )
        nodes.append(
            makeNode(
                id: "running-12",
                parentId: "root",
                depth: 1,
                label: "运行节点 12",
                status: .running,
                health: .healthy,
                attribution: AgentTopologyNodeAttribution(elapsedMs: 42_000, durationShare: 0.35, isCriticalPath: false)
            )
        )

        let tree = AgentTopologyTree(
            waveId: "w-12-dag",
            rootNodeId: "root",
            nodes: nodes,
            summary: AgentTopologySummary(totalNodes: 13, maxDepth: 1, runningNodes: 1, stalledNodes: 1)
        )

        let layout = TopologyDagLayout.computeDagLayout(for: tree, availableWidth: 468)
        // DAG 脉络必须 1:1 展开全部真实节点与边，不做兄弟合并/聚合。
        XCTAssertEqual(layout.nodes.count, 13)
        XCTAssertEqual(layout.edges.count, 12)
        XCTAssertFalse(layout.nodes.contains(where: { $0.isAggregatedGroup }))
        assertDagLayoutNonOverlapping(layout)

        for idx in 1...10 {
            XCTAssertTrue(layout.nodes.contains(where: { $0.id == "h-\(idx)" && $0.aggregatedHealthyNodes.isEmpty }))
        }
        XCTAssertTrue(layout.nodes.contains(where: { $0.id == "stalled-11" }))
        XCTAssertTrue(layout.nodes.contains(where: { $0.id == "running-12" }))
        // 高密度（maxRows >= 6）行高 34、间距 6、上下内边距 10：12 * 34 + 11 * 6 + 20 = 494 > 268
        XCTAssertGreaterThan(layout.contentSize.height, TopologyDagLayout.dagMaxScrollHeight)
        XCTAssertEqual(layout.contentSize.height, 494, accuracy: 0.5)
    }

    func testDisplayLabelStripsLeadingCJKPunctuationAfterCommonPrefixRemoval() {
        let root = makeNode(id: "root", depth: 0, kind: .orchestrator, label: "主控")
        let s1 = makeNode(
            id: "s1",
            parentId: "root",
            depth: 1,
            label: "子代理",
            taskSnippet: "你是子代理，不碰 Multica 和 ONES。只读 /Users/a"
        )
        let s2 = makeNode(
            id: "s2",
            parentId: "root",
            depth: 1,
            label: "子代理",
            taskSnippet: "你是子代理，不碰 Multica 和 ONES；只读 /Users/b"
        )
        let s3 = makeNode(
            id: "s3",
            parentId: "root",
            depth: 1,
            label: "子代理",
            taskSnippet: "你是子代理，不碰 Multica 和 ONES、复核 /Users/c"
        )
        let siblings = [root, s1, s2, s3]

        let label1 = TopologyNodeVisuals.displayLabel(for: s1, in: siblings)
        let label2 = TopologyNodeVisuals.displayLabel(for: s2, in: siblings)
        let label3 = TopologyNodeVisuals.displayLabel(for: s3, in: siblings)

        for label in [label1, label2, label3] {
            XCTAssertFalse(label.hasPrefix("。"), "不应以中文句号开头: \(label)")
            XCTAssertFalse(label.hasPrefix("；"), "不应以中文分号开头: \(label)")
            XCTAssertFalse(label.hasPrefix("、"), "不应以中文顿号开头: \(label)")
        }
        XCTAssertTrue(label1.contains("只读 /Users/a"))
        XCTAssertTrue(label2.contains("只读 /Users/b"))
        XCTAssertTrue(label3.contains("复核 /Users/c"))
        XCTAssertEqual(Set([label1, label2, label3]).count, 3)

        // 覆盖完全相同前缀直到句号前的兄弟节点场景
        let pairA = makeNode(
            id: "pa",
            parentId: "root",
            depth: 1,
            label: "任务",
            taskSnippet: "你是子代理，不碰 Multica 和 ONES。只读 /Users/a"
        )
        let pairB = makeNode(
            id: "pb",
            parentId: "root",
            depth: 1,
            label: "任务",
            taskSnippet: "你是子代理，不碰 Multica 和 ONES。只读 /Users/b"
        )
        let pairLabelA = TopologyNodeVisuals.displayLabel(for: pairA, in: [root, pairA, pairB])
        let pairLabelB = TopologyNodeVisuals.displayLabel(for: pairB, in: [root, pairA, pairB])
        XCTAssertFalse(pairLabelA.hasPrefix("。"))
        XCTAssertFalse(pairLabelB.hasPrefix("。"))
        XCTAssertNotEqual(pairLabelA, pairLabelB)
    }

    func testComputeDagLayoutPreservesDfsParentGroupingForNestedDag() {
        // 故意交错输入顺序，验证 layout 按父节点 DFS 顺序聚类，减少交叉边。
        let tree = AgentTopologyTree(
            waveId: "w-dfs-order",
            rootNodeId: "root",
            nodes: [
                makeNode(id: "root", depth: 0, kind: .orchestrator),
                makeNode(id: "p1", parentId: "root", depth: 1),
                makeNode(id: "p2", parentId: "root", depth: 1),
                makeNode(id: "p2-c1", parentId: "p2", depth: 2, kind: .inSessionSubagent),
                makeNode(id: "p1-c1", parentId: "p1", depth: 2, kind: .inSessionSubagent),
                makeNode(id: "p1-c2", parentId: "p1", depth: 2, kind: .inSessionSubagent),
            ],
            summary: AgentTopologySummary(totalNodes: 6, maxDepth: 2)
        )
        let layout = TopologyDagLayout.computeDagLayout(for: tree, availableWidth: 468)
        XCTAssertEqual(layout.nodes.count, 6)
        XCTAssertEqual(layout.edges.count, 5)
        assertDagLayoutNonOverlapping(layout)

        let byId = Dictionary(uniqueKeysWithValues: layout.nodes.map { ($0.id, $0.frame) })
        let p1c1Y = try! XCTUnwrap(byId["p1-c1"]?.midY)
        let p1c2Y = try! XCTUnwrap(byId["p1-c2"]?.midY)
        let p2c1Y = try! XCTUnwrap(byId["p2-c1"]?.midY)
        XCTAssertLessThan(p1c1Y, p1c2Y)
        XCTAssertLessThan(p1c2Y, p2c1Y, "p1 的子节点应排在 p2 的子节点之前，避免跨父连线交叉")
    }

    func testHighConcurrencyTreeFoldsHealthyLeavesExceptionFirstAndCapsDepthIndent() {
        var nodes: [AgentTopologyNode] = [
            makeNode(
                id: "root",
                depth: 0,
                kind: .orchestrator,
                label: "主控",
                status: .running,
                attribution: AgentTopologyNodeAttribution(elapsedMs: 120_000, durationShare: 1.0, isCriticalPath: true)
            )
        ]
        for idx in 1...10 {
            nodes.append(
                makeNode(
                    id: "h-\(idx)",
                    parentId: "root",
                    depth: 1,
                    label: "完成任务 \(idx)",
                    status: .done,
                    health: .healthy,
                    attribution: AgentTopologyNodeAttribution(elapsedMs: 10_000, durationShare: 0.08)
                )
            )
        }
        nodes.append(
            makeNode(
                id: "stalled-11",
                parentId: "root",
                depth: 1,
                label: "异常卡住 11",
                status: .stalled,
                health: .alert,
                attribution: AgentTopologyNodeAttribution(elapsedMs: 90_000, durationShare: 0.75, isCriticalPath: true)
            )
        )
        nodes.append(
            makeNode(
                id: "running-12",
                parentId: "root",
                depth: 1,
                label: "运行中 12",
                status: .running,
                health: .healthy,
                attribution: AgentTopologyNodeAttribution(elapsedMs: 30_000, durationShare: 0.25)
            )
        )

        let tree = AgentTopologyTree(
            waveId: "w-12-tree",
            rootNodeId: "root",
            nodes: nodes,
            summary: AgentTopologySummary(totalNodes: 13, maxDepth: 1, runningNodes: 1, stalledNodes: 1)
        )

        let collapsed = WaveTopologyDrilldownView.buildTreeDisplayItems(for: tree, showAllCompleted: false)
        XCTAssertEqual(collapsed.foldedNodeCount, 10)
        XCTAssertEqual(collapsed.items.count, 4)
        XCTAssertEqual(collapsed.items[0].id, "root")
        XCTAssertEqual(collapsed.items[1].id, "stalled-11")
        XCTAssertEqual(collapsed.items[2].id, "running-12")
        if case let .foldedCompletedGroup(_, parentId, depth, groupNodes, lineSpec) = collapsed.items[3] {
            XCTAssertEqual(parentId, "root")
            XCTAssertEqual(depth, 1)
            XCTAssertEqual(groupNodes.count, 10)
            XCTAssertTrue(lineSpec.isLastSibling)
        } else {
            XCTFail("期望第 4 项为折叠的健康已完成组")
        }

        let expanded = WaveTopologyDrilldownView.buildTreeDisplayItems(for: tree, showAllCompleted: true)
        XCTAssertEqual(expanded.foldedNodeCount, 0)
        XCTAssertEqual(expanded.items.count, 13)

        // 深层缩进封顶 3 层（56pt：竖干对准根节点状态点中心 11pt + 2*16pt + 13pt）且 depth >= 4 展示 L{depth} 微标
        XCTAssertEqual(TopologyTreeBranchGuide.clampedVisualDepth(for: 3), 3)
        XCTAssertEqual(TopologyTreeBranchGuide.clampedVisualDepth(for: 5), 3)
        XCTAssertEqual(TopologyTreeBranchGuide.guideWidth(for: 3), 56)
        XCTAssertEqual(TopologyTreeBranchGuide.guideWidth(for: 5), 56)
        XCTAssertNil(TopologyNodeVisuals.depthBadgeText(for: 3))
        XCTAssertEqual(TopologyNodeVisuals.depthBadgeText(for: 4), "L4")
        XCTAssertEqual(TopologyNodeVisuals.depthBadgeText(for: 5), "L5")
    }

    @MainActor
    func testFifteenNodeDeepTopologyMainCardAndDrilldownRenderOffscreen() throws {
        var nodes: [AgentTopologyNode] = [
            makeNode(
                id: "root",
                depth: 0,
                kind: .orchestrator,
                label: "主控调度",
                status: .running,
                attribution: AgentTopologyNodeAttribution(elapsedMs: 180_000, durationShare: 1.0, isCriticalPath: true)
            )
        ]
        for idx in 1...10 {
            nodes.append(
                makeNode(
                    id: "leaf-\(idx)",
                    parentId: "root",
                    depth: 1,
                    label: "完成模块 \(idx)",
                    status: .done,
                    health: .healthy,
                    attribution: AgentTopologyNodeAttribution(elapsedMs: 12_000, durationShare: 0.07, totalTokens: 6_000)
                )
            )
        }
        nodes.append(makeNode(id: "d1", parentId: "root", depth: 1, label: "层 1", status: .running))
        nodes.append(makeNode(id: "d2", parentId: "d1", depth: 2, kind: .inSessionSubagent, label: "层 2", status: .running))
        nodes.append(makeNode(id: "d3", parentId: "d2", depth: 3, kind: .inSessionSubagent, label: "层 3", status: .running))
        nodes.append(
            makeNode(
                id: "d5",
                parentId: "d3",
                depth: 5,
                kind: .inSessionSubagent,
                label: "深层 5 卡住节点",
                status: .stalled,
                health: .alert,
                stalledDetail: "深层嵌套卡住",
                attribution: AgentTopologyNodeAttribution(elapsedMs: 95_000, durationShare: 0.55, isCriticalPath: true)
            )
        )
        XCTAssertEqual(nodes.count, 15)

        let tree = AgentTopologyTree(
            waveId: "w-15-deep",
            rootNodeId: "root",
            nodes: nodes,
            summary: AgentTopologySummary(totalNodes: 15, maxDepth: 5, runningNodes: 3, stalledNodes: 1)
        )
        let wave = try makeWave(isRunning: true, topology: tree)

        var expanded: Bool? = false
        let binding = Binding(get: { expanded }, set: { expanded = $0 })
        let mainCard = WaveSubtasksSection(
            wave: wave,
            overrideExpanded: binding,
            onCopyRemediation: { _ in },
            onOpenTopologyDrilldown: { _ in }
        )
        .frame(width: 460)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let cardHost = NSHostingView(rootView: mainCard)
        cardHost.frame = NSRect(x: 0, y: 0, width: 460, height: 320)
        cardHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(cardHost.fittingSize.height, 0)

        for mode in [TopologyDrilldownMode.tree, TopologyDrilldownMode.dag] {
            let drilldown = WaveTopologyDrilldownView(
                topology: tree,
                waveIsRunning: true,
                initialFocusNodeId: "d5",
                initialMode: mode,
                onBack: {}
            )
            .frame(width: 468)
            .padding(12)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

            let host = NSHostingView(rootView: drilldown)
            host.frame = NSRect(x: 0, y: 0, width: 492, height: 480)
            host.layoutSubtreeIfNeeded()
            XCTAssertGreaterThan(host.fittingSize.height, 80, "15-node mode \(mode.rawValue) should render cleanly")
        }
    }

    @MainActor
    func testExpandedHeightShrinkHoldPreventsImmediateHoverCollapseAfterDrilldown() {
        let store = PulseStore(socketPath: "/tmp/nonexistent-topology-shrink-hold.sock")
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)

        store.setExpanded(true)
        store.updateDesiredExpandedHeight(420, now: t0)
        XCTAssertNil(store.expandedHeightShrinkHoldHeight)

        // 点击底部「拓扑 >」后高度从 420 骤缩到 220，粘性包络应保留 420
        store.updateDesiredExpandedHeight(220, now: t0.addingTimeInterval(0.1))
        XCTAssertEqual(store.desiredExpandedHeight, 220)
        XCTAssertEqual(store.expandedHeightShrinkHoldHeight, 420)

        // 连续多帧动画继续微缩到 205，不应把包络冲小
        store.updateDesiredExpandedHeight(205, now: t0.addingTimeInterval(0.2))
        XCTAssertEqual(
            store.resolveHoverExpandedHeight(mouseInsideActualRect: false, now: t0.addingTimeInterval(0.3)),
            420
        )

        // Sticky Ghost Footprint：无 2.5s 墙钟超时悬崖，即使经过 4.0s 和 30.0s 仍保持包络 420
        XCTAssertEqual(
            store.resolveHoverExpandedHeight(mouseInsideActualRect: false, now: t0.addingTimeInterval(4.0)),
            420
        )
        XCTAssertEqual(
            store.resolveHoverExpandedHeight(mouseInsideActualRect: false, now: t0.addingTimeInterval(30.0)),
            420
        )
        XCTAssertEqual(store.expandedHeightShrinkHoldHeight, 420)

        // 光标向上滑进新切面矩形后立即解除包络，恢复精确高度 205
        XCTAssertEqual(
            store.resolveHoverExpandedHeight(mouseInsideActualRect: true, now: t0.addingTimeInterval(30.1)),
            205
        )
        XCTAssertNil(store.expandedHeightShrinkHoldHeight)

        // 内容重新长回并超过包络高度时自动释放（380 → 210 → 390）
        store.updateDesiredExpandedHeight(380, now: t0.addingTimeInterval(31.0))
        store.updateDesiredExpandedHeight(210, now: t0.addingTimeInterval(31.1))
        XCTAssertEqual(store.expandedHeightShrinkHoldHeight, 380)
        store.updateDesiredExpandedHeight(390, now: t0.addingTimeInterval(31.2))
        XCTAssertNil(store.expandedHeightShrinkHoldHeight)
        XCTAssertEqual(
            store.resolveHoverExpandedHeight(mouseInsideActualRect: false, now: t0.addingTimeInterval(31.3)),
            390
        )

        // 手动通过 setExpanded(false) 收起抽屉时同步清空包络
        store.updateDesiredExpandedHeight(360, now: t0.addingTimeInterval(32.0))
        store.updateDesiredExpandedHeight(220, now: t0.addingTimeInterval(32.1))
        XCTAssertNotNil(store.expandedHeightShrinkHoldHeight)
        store.setExpanded(false)
        XCTAssertNil(store.expandedHeightShrinkHoldHeight)

        // 直接赋值 isExpanded = false 时通过 didSet 同步清空包络
        store.setExpanded(true)
        store.updateDesiredExpandedHeight(360, now: t0.addingTimeInterval(33.0))
        store.updateDesiredExpandedHeight(220, now: t0.addingTimeInterval(33.1))
        XCTAssertNotNil(store.expandedHeightShrinkHoldHeight)
        store.isExpanded = false
        XCTAssertNil(store.expandedHeightShrinkHoldHeight)

        // 显式调用 clearExpandedHeightShrinkHold() 时同步清空包络
        store.setExpanded(true)
        store.updateDesiredExpandedHeight(360, now: t0.addingTimeInterval(34.0))
        store.updateDesiredExpandedHeight(220, now: t0.addingTimeInterval(34.1))
        XCTAssertNotNil(store.expandedHeightShrinkHoldHeight)
        store.clearExpandedHeightShrinkHold()
        XCTAssertNil(store.expandedHeightShrinkHoldHeight)
    }

    // MARK: - 15. 拓扑状态点实时语义 + DAG 贝塞尔流动信号 + 去重指标回归测试

    func testTopologyNodeRealStatusMotionAndAlertMapping() {
        let running = makeNode(id: "r", parentId: "root", depth: 1, label: "运行子任务", status: .running, health: .healthy)
        let failed = makeNode(id: "f", parentId: "root", depth: 1, label: "失败子任务", status: .failed, health: .alert)
        let alertWhileRunning = makeNode(id: "a", parentId: "root", depth: 1, label: "运行中红灯", status: .running, health: .alert)
        let slow = makeNode(id: "s", parentId: "root", depth: 1, label: "变慢子任务", status: .slow, health: .watch)
        let done = makeNode(id: "d", parentId: "root", depth: 1, label: "已完成子任务", status: .done, health: .healthy)
        let aborted = makeNode(id: "ab", parentId: "root", depth: 1, label: "已中止子任务", status: .aborted, health: .healthy)

        XCTAssertEqual(TopologyNodeVisuals.motionMode(for: running), .runningPulse)
        XCTAssertEqual(TopologyNodeVisuals.motionMode(for: failed), .urgentAlertPulse)
        XCTAssertEqual(TopologyNodeVisuals.motionMode(for: alertWhileRunning), .urgentAlertPulse)
        XCTAssertTrue(TopologyNodeVisuals.isSevereAlert(alertWhileRunning))
        XCTAssertEqual(TopologyNodeVisuals.motionMode(for: slow), .warningPulse)
        XCTAssertEqual(TopologyNodeVisuals.motionMode(for: done), .still, "已完成节点必须静止，不做无意义循环动效")
        XCTAssertEqual(TopologyNodeVisuals.motionMode(for: aborted), .still)
        XCTAssertEqual(TopologyNodeVisuals.shortStatusLabel(for: failed), "失败")
        XCTAssertEqual(TopologyNodeVisuals.shortStatusLabel(for: done), "已完成")
        XCTAssertEqual(TopologyNodeVisuals.shortStatusLabel(for: aborted), "已中止")
    }

    func testTopologyDagFlowingEdgeGatingBezierMathAndDeduplicatedInspectorMetrics() {
        let start = CGPoint(x: 100, y: 50)
        let c1 = CGPoint(x: 140, y: 50)
        let c2 = CGPoint(x: 160, y: 110)
        let end = CGPoint(x: 200, y: 110)

        let p0 = TopologyNodeVisuals.cubicBezierPoint(t: 0, start: start, control1: c1, control2: c2, end: end)
        let pMid = TopologyNodeVisuals.cubicBezierPoint(t: 0.5, start: start, control1: c1, control2: c2, end: end)
        let p1 = TopologyNodeVisuals.cubicBezierPoint(t: 1, start: start, control1: c1, control2: c2, end: end)
        XCTAssertEqual(p0.x, 100, accuracy: 0.01)
        XCTAssertEqual(p0.y, 50, accuracy: 0.01)
        XCTAssertEqual(pMid.x, 150, accuracy: 0.01)
        XCTAssertEqual(pMid.y, 80, accuracy: 0.01)
        XCTAssertEqual(p1.x, 200, accuracy: 0.01)
        XCTAssertEqual(p1.y, 110, accuracy: 0.01)

        let runningEdge = TopologyDagEdge(
            fromNodeId: "root",
            toNodeId: "c1",
            startPoint: start,
            endPoint: end,
            controlPoint1: c1,
            controlPoint2: c2,
            isCriticalPath: false,
            childStatus: .running
        )
        let doneEdge = TopologyDagEdge(
            fromNodeId: "root",
            toNodeId: "c2",
            startPoint: start,
            endPoint: end,
            controlPoint1: c1,
            controlPoint2: c2,
            isCriticalPath: true,
            childStatus: .done
        )
        XCTAssertTrue(TopologyNodeVisuals.shouldFlowEdge(runningEdge, childNode: nil))
        XCTAssertFalse(TopologyNodeVisuals.shouldFlowEdge(doneEdge, childNode: nil))

        let attr = AgentTopologyNodeAttribution(
            elapsedMs: 115_000,
            durationShare: 0.29,
            totalTokens: 760_000,
            estimatedCostUsd: 0.26,
            isCriticalPath: false,
            isBottleneck: false
        )
        let inspector = TopologyNodeVisuals.formatInspectorMetrics(attr, depth: 1)
        XCTAssertEqual(inspector, "1m 55s · 29% · 760K · $0.3", "Inspector 费用不可重复拼接")
    }

    // MARK: - 14. Silk Horizon Single-Line Live Step Rail

    @MainActor
    func testSilkLiveStepRailRendersRunningStateCollapsedByDefault() {
        XCTAssertFalse(WaveTimelineSection.defaultSectionExpanded(isWaveRunning: true))

        let nowMs = Date().timeIntervalSince1970 * 1000
        let steps = [
            TurnTimelineStep(id: "s1", ts: nowMs - 8_000, kind: "read", label: "阅读 NotchShape.swift", status: "done"),
            TurnTimelineStep(id: "s2", ts: nowMs - 2_000, kind: "edit", label: "正在编辑 WaveCardView.swift", status: "running")
        ]
        var expanded = false
        let binding = Binding(get: { expanded }, set: { expanded = $0 })

        let view = WaveTimelineSection(
            allSteps: steps,
            isWaveRunning: true,
            waveStartedAtMs: nowMs - 10_000,
            liveStepStartedAtMs: nowMs - 2_000,
            sourceChanges: [FileChangeSummary(path: "WaveCardView.swift", addedLines: 14, removedLines: 6)],
            isDrawerVisible: true,
            defaultCollapsedWhenSettled: true,
            isExpanded: binding
        )
        .frame(width: 420)
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 420, height: 120)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 420)
        XCTAssertGreaterThan(host.fittingSize.height, 0)
        XCTAssertLessThan(host.fittingSize.height, 64, "运行中默认单行活体轨道应保持紧凑单行高度")
    }

    @MainActor
    func testCollapsedRunningTimelineAlwaysUsesSubtleLoadingRowWithRunningLabel() {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let thinkingStep = TurnTimelineStep(
            id: "t-think",
            ts: nowMs - 4_000,
            kind: "thinking",
            label: "当前思考中",
            status: "running"
        )
        let bashStep = TurnTimelineStep(
            id: "t-bash",
            ts: nowMs - 2_000,
            kind: "command",
            label: "运行 swift test",
            status: "running"
        )

        XCTAssertEqual(WaveTimelineSection.collapsedRunningTitle, "运行中")
        XCTAssertTrue(
            WaveTimelineSection.shouldRenderCollapsedRunningLoadingRow(
                isWaveRunning: true,
                isSectionExpanded: false
            )
        )
        XCTAssertFalse(
            WaveTimelineSection.shouldRenderCollapsedRunningLoadingRow(
                isWaveRunning: true,
                isSectionExpanded: true
            )
        )
        XCTAssertFalse(
            WaveTimelineSection.shouldRenderCollapsedRunningLoadingRow(
                isWaveRunning: false,
                isSectionExpanded: false
            )
        )

        for steps in [[thinkingStep], [thinkingStep, bashStep]] {
            var expanded = false
            let binding = Binding(get: { expanded }, set: { expanded = $0 })
            let view = WaveTimelineSection(
                allSteps: steps,
                isWaveRunning: true,
                waveStartedAtMs: nowMs - 20_000,
                liveStepStartedAtMs: nowMs - 2_000,
                sourceChanges: [],
                isDrawerVisible: true,
                defaultCollapsedWhenSettled: true,
                isExpanded: binding
            )
            .frame(width: 420)
            .padding(8)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

            let host = NSHostingView(rootView: view)
            host.frame = NSRect(x: 0, y: 0, width: 420, height: 120)
            host.layoutSubtreeIfNeeded()
            XCTAssertGreaterThan(host.fittingSize.height, 0)
            XCTAssertLessThan(host.fittingSize.height, 64, "运行态微 loading 折叠行应保持紧凑单行高度")
        }
    }

    func testPerRowTopologyRailGeometryAndMetaComputeExactLines() {
        XCTAssertEqual(TopologyTreeRailGeometry.trunkX(forLevel: 1), 7)
        XCTAssertEqual(TopologyTreeRailGeometry.trunkX(forLevel: 2), 31)
        XCTAssertEqual(TopologyTreeRailGeometry.trunkX(forLevel: 3), 55)
        XCTAssertEqual(TopologyTreeRailGeometry.contentIndent(forLevel: 1), 24)
        XCTAssertEqual(TopologyTreeRailGeometry.contentIndent(forLevel: 2), 48)
        XCTAssertEqual(TopologyTreeRailGeometry.contentIndent(forLevel: 3), 72)
        XCTAssertEqual(TopologyTreeRailGeometry.headerGlyphMidY, 12)

        // DFS 顺序：A(1), B(2), B1(3), C(2), D(1，例如末尾折叠组)
        let metas = TopologyTreeRailRowMeta.compute(forLevels: [1, 2, 3, 2, 1])
        XCTAssertEqual(metas.count, 5)
        XCTAssertEqual(
            metas[0],
            TopologyTreeRailRowMeta(level: 1, isLastSibling: false, continuingAncestorLevels: [], hasVisibleDirectChild: true)
        )
        XCTAssertEqual(
            metas[1],
            TopologyTreeRailRowMeta(level: 2, isLastSibling: false, continuingAncestorLevels: [1], hasVisibleDirectChild: true)
        )
        XCTAssertEqual(
            metas[2],
            TopologyTreeRailRowMeta(level: 3, isLastSibling: true, continuingAncestorLevels: [1, 2], hasVisibleDirectChild: false)
        )
        XCTAssertEqual(
            metas[3],
            TopologyTreeRailRowMeta(level: 2, isLastSibling: true, continuingAncestorLevels: [1], hasVisibleDirectChild: false)
        )
        XCTAssertEqual(
            metas[4],
            TopologyTreeRailRowMeta(level: 1, isLastSibling: true, continuingAncestorLevels: [], hasVisibleDirectChild: false)
        )

        // depth >= 4 截断到视觉第 3 层后，不误报 direct child 延伸桩
        let deep = TopologyTreeRailRowMeta.compute(forLevels: [1, 2, 3, 4])
        XCTAssertEqual(deep[2].level, 3)
        XCTAssertFalse(deep[2].hasVisibleDirectChild)
        XCTAssertFalse(deep[2].isLastSibling)
        XCTAssertTrue(deep[3].isLastSibling)
    }

    func testResolvedRemediationActionExposesActionableFixForFinishedAlertNodes() throws {
        // 1. 已结束但「校验仍失败未修复」的子节点绝不能被 !isFinished 误杀，必须露出「复制修复指令」
        let finishedFailingNode = makeNode(
            id: "child-fail-1",
            parentId: "root",
            depth: 1,
            label: "NotchRootView Optimizer",
            status: .done,
            health: .alert,
            reconciliation: SubagentReconciliationReport(
                verdict: .failingClaim,
                summary: "改 1 文件 · 校验仍失败未修复",
                claimedCompleted: true,
                mutatedSourceFiles: 1,
                verifyPassCount: 0,
                verifyFailCount: 1
            ),
            remediationPrompt: "请排查 NotchRootView.swift 校验失败项并修复。"
        )
        let finishedAction = try XCTUnwrap(
            WaveTopologyDrilldownView.resolvedRemediationAction(
                for: finishedFailingNode,
                isMarkedFP: false,
                waveIsRunning: false
            )
        )
        XCTAssertEqual(finishedAction.label, "复制修复指令")
        XCTAssertEqual(finishedAction.prompt, "请排查 NotchRootView.swift 校验失败项并修复。")

        // 2. 即使后端未提供 remediationPrompt，严重告警节点仍应生成兜底可复制指令
        let fallbackAlertNode = makeNode(
            id: "child-fail-no-prompt",
            parentId: "root",
            depth: 1,
            label: "Fallback Node",
            status: .done,
            health: .alert,
            reconciliation: SubagentReconciliationReport(
                verdict: .failingClaim,
                summary: "改 1 文件 · 校验仍失败未修复",
                claimedCompleted: true,
                mutatedSourceFiles: 1,
                verifyPassCount: 0,
                verifyFailCount: 1
            ),
            remediationPrompt: nil
        )
        let fallbackAction = try XCTUnwrap(
            WaveTopologyDrilldownView.resolvedRemediationAction(
                for: fallbackAlertNode,
                isMarkedFP: false,
                waveIsRunning: false
            )
        )
        XCTAssertEqual(fallbackAction.label, "复制修复指令")
        XCTAssertTrue(fallbackAction.prompt.contains("a.ts"))

        // 3. 标为误报后不再露出处理指令
        XCTAssertNil(
            WaveTopologyDrilldownView.resolvedRemediationAction(
                for: finishedFailingNode,
                isMarkedFP: true,
                waveIsRunning: false
            )
        )

        // 4. 运行中卡死节点文案保持「复制纠偏」
        let runningStalledNode = makeNode(
            id: "child-stalled",
            parentId: "root",
            depth: 1,
            label: "Stalled Worker",
            status: .stalled,
            health: .alert,
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: 60_000,
                activeMs: 15_000,
                blockedMs: 45_000,
                durationShare: 0.75,
                isCriticalPath: true,
                isBottleneck: true
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .inProgress,
                summary: "疑似阻塞",
                claimedCompleted: false,
                mutatedSourceFiles: 0,
                verifyPassCount: 0,
                verifyFailCount: 0
            ),
            remediationPrompt: "请引导 Stalled Worker 继续执行。"
        )
        let runningAction = try XCTUnwrap(
            WaveTopologyDrilldownView.resolvedRemediationAction(
                for: runningStalledNode,
                isMarkedFP: false,
                waveIsRunning: true
            )
        )
        XCTAssertEqual(runningAction.label, "复制纠偏")
    }
}
