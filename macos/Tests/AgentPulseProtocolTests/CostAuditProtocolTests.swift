import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class CostAuditProtocolTests: XCTestCase {

    func testDecodesFullCostAuditSnapshotFrame() throws {
        let json = """
        {
          "type": "cost_audit_snapshot",
          "snapshot": {
            "status": "ready",
            "days": 14,
            "updatedAt": 1759260900000,
            "totals": {
              "taskCount": 12,
              "sessionCount": 5,
              "subagentCallCount": 4,
              "burnInput": 180000,
              "burnOutput": 24500,
              "cacheRead": 920000,
              "cacheWrite": 65000,
              "subagentBurnTokens": 42000,
              "estimatedWastedBurnTokens": 38500,
              "wasteRatio": 0.188,
              "costUsd": 1.42
            },
            "byAgent": [
              {
                "agent": "claude-code",
                "taskCount": 8,
                "subagentCallCount": 3,
                "burnInput": 130000,
                "burnOutput": 18000,
                "cacheRead": 700000,
                "cacheWrite": 50000,
                "estimatedWastedBurnTokens": 28000
              },
              {
                "agent": "copilot",
                "taskCount": 4,
                "subagentCallCount": 1,
                "burnInput": 50000,
                "burnOutput": 6500,
                "cacheRead": 220000,
                "cacheWrite": 15000,
                "estimatedWastedBurnTokens": 10500
              }
            ],
            "behaviorInsights": [
              {
                "id": "insight-snowball-1",
                "kind": "large_output_snowball",
                "severity": "high",
                "title": "大输出滚雪球放大",
                "evidence": "4 个任务在单轮读取超大输出后连续多轮带着全量缓存重放。",
                "suggestion": "开启大输出裁剪与分段读取策略，避免整日志直接进上下文。",
                "affectedTaskCount": 4,
                "estimatedSaveableBurnTokens": 26000,
                "actionKind": "enable_playbook",
                "recommendedPlaybookId": "output-budget-trim",
                "sampleTaskIds": ["task-1"]
              }
            ],
            "topTasks": [
              {
                "taskId": "task-1",
                "sessionId": "sess-1",
                "agent": "claude-code",
                "projectKey": "/Users/dev/agentBuild",
                "intentTitle": "排查并修复 SwiftUI 设置页编译问题",
                "startedAt": 1759260000000,
                "endedAt": 1759260320000,
                "durationMs": 320000,
                "scale": "M",
                "mutatedFiles": ["SettingsView.swift", "CostAuditView.swift"],
                "verifiedPass": true,
                "turnCount": 9,
                "mainBurnInput": 64000,
                "mainBurnOutput": 9200,
                "mainCacheRead": 310000,
                "mainCacheWrite": 22000,
                "totalBurnInput": 82000,
                "totalBurnOutput": 12400,
                "totalCacheRead": 405000,
                "totalCacheWrite": 28000,
                "costUsd": 0.68,
                "subagents": [
                  {
                    "id": "sub-1",
                    "sourceKind": "subagent",
                    "agent": "copilot",
                    "model": "gpt-5-mini",
                    "turns": 3,
                    "burnInput": 18000,
                    "burnOutput": 3200,
                    "cacheRead": 95000,
                    "cacheWrite": 6000,
                    "costUsd": 0.11,
                    "exitCode": 1,
                    "failed": true,
                    "duplicateReadFiles": ["SettingsView.swift"],
                    "startedAt": 1759260080000,
                    "durationMs": 48000
                  }
                ],
                "subagentBurnTokens": 21200,
                "failedSubagentCount": 1,
                "duplicateReadCount": 1,
                "estimatedWastedBurnTokens": 19500,
                "wasteRatio": 0.207,
                "findings": [
                  {
                    "kind": "large_output_snowball",
                    "severity": "high",
                    "title": "单轮大输出引发后续缓存放大",
                    "summary": "第 3 轮工具返回 84 KB，导致后续 5 轮缓存输入持续放大。",
                    "wastedBurnTokens": 14000,
                    "amplifiedCacheTokens": 180000,
                    "evidenceTurnSeqs": [3, 4, 5],
                    "highlightTool": "read_file",
                    "highlightTarget": "macos/Sources/AgentPulseNotch/Views/Settings/SettingsView.swift",
                    "actionKind": "enable_playbook",
                    "recommendedPlaybookId": "output-budget-trim",
                    "habitTip": "按行范围分段读取大文件，避免一次性全量读入。"
                  }
                ],
                "topTools": [
                  {
                    "tool": "read_file",
                    "calls": 7,
                    "avgBurnPerCall": 4200,
                    "totalResultBytes": 92160
                  }
                ],
                "turnTimeline": [
                  {
                    "seq": 3,
                    "timestamp": 1759260050000,
                    "model": "claude-sonnet-4-5",
                    "burnInput": 14000,
                    "burnOutput": 1800,
                    "cacheRead": 62000,
                    "cacheWrite": 8000,
                    "contextSize": 76000,
                    "contextDelta": 28000,
                    "toolNames": ["read_file"],
                    "toolResultBytes": 86016,
                    "flags": ["large_tool_output", "context_spike"],
                    "note": "整文件读取触发上下文跃升"
                  }
                ]
              }
            ],
            "errorMessage": null
          }
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
        guard case let .costAuditSnapshot(snapshot) = message else {
            return XCTFail("expected .costAuditSnapshot, got \(message)")
        }

        XCTAssertEqual(snapshot.status, .ready)
        XCTAssertEqual(snapshot.days, 14)
        XCTAssertEqual(snapshot.updatedAt, 1_759_260_900_000)
        XCTAssertNil(snapshot.errorMessage)

        XCTAssertEqual(snapshot.totals.taskCount, 12)
        XCTAssertEqual(snapshot.totals.sessionCount, 5)
        XCTAssertEqual(snapshot.totals.subagentCallCount, 4)
        XCTAssertEqual(snapshot.totals.burnInput, 180_000)
        XCTAssertEqual(snapshot.totals.burnOutput, 24_500)
        XCTAssertEqual(snapshot.totals.cacheRead, 920_000)
        XCTAssertEqual(snapshot.totals.cacheWrite, 65_000)
        XCTAssertEqual(snapshot.totals.subagentBurnTokens, 42_000)
        XCTAssertEqual(snapshot.totals.estimatedWastedBurnTokens, 38_500)
        XCTAssertEqual(snapshot.totals.wasteRatio, 0.188, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(snapshot.totals.costUsd), 1.42, accuracy: 0.0001)
        XCTAssertNil(snapshot.guardrailScorecard)
        XCTAssertNil(snapshot.guardrailOpportunities)

        XCTAssertEqual(snapshot.byAgent.count, 2)
        XCTAssertEqual(snapshot.byAgent[0].id, "claude-code")
        XCTAssertEqual(snapshot.byAgent[1].agent, "copilot")

        XCTAssertEqual(snapshot.behaviorInsights.count, 1)
        let insight = snapshot.behaviorInsights[0]
        XCTAssertEqual(insight.id, "insight-snowball-1")
        XCTAssertEqual(insight.actionKind, "enable_playbook")
        XCTAssertEqual(insight.recommendedPlaybookId, "output-budget-trim")
        XCTAssertEqual(insight.sampleTaskIds, ["task-1"])

        XCTAssertEqual(snapshot.topTasks.count, 1)
        let task = snapshot.topTasks[0]
        XCTAssertEqual(task.id, "task-1")
        XCTAssertEqual(task.projectKey, "/Users/dev/agentBuild")
        XCTAssertEqual(task.mutatedFiles, ["SettingsView.swift", "CostAuditView.swift"])
        XCTAssertTrue(task.verifiedPass)
        XCTAssertEqual(try XCTUnwrap(task.costUsd), 0.68, accuracy: 0.0001)

        XCTAssertEqual(task.subagents.count, 1)
        let sub = task.subagents[0]
        XCTAssertEqual(sub.id, "sub-1")
        XCTAssertEqual(sub.model, "gpt-5-mini")
        XCTAssertEqual(sub.exitCode, 1)
        XCTAssertTrue(sub.failed)
        XCTAssertEqual(sub.duplicateReadFiles, ["SettingsView.swift"])
        XCTAssertEqual(try XCTUnwrap(sub.costUsd), 0.11, accuracy: 0.0001)

        XCTAssertEqual(task.findings.count, 1)
        let finding = task.findings[0]
        XCTAssertEqual(finding.evidenceTurnSeqs, [3, 4, 5])
        XCTAssertEqual(finding.highlightTool, "read_file")
        XCTAssertEqual(finding.habitTip, "按行范围分段读取大文件，避免一次性全量读入。")

        XCTAssertEqual(task.topTools.count, 1)
        XCTAssertEqual(task.topTools[0].id, "read_file")
        XCTAssertEqual(task.topTools[0].avgBurnPerCall, 4200)
        XCTAssertEqual(task.topTools[0].totalResultBytes, 92160)

        XCTAssertEqual(task.turnTimeline.count, 1)
        XCTAssertEqual(task.turnTimeline[0].id, 3)
        XCTAssertEqual(task.turnTimeline[0].flags, ["large_tool_output", "context_spike"])
        XCTAssertEqual(task.turnTimeline[0].note, "整文件读取触发上下文跃升")
    }

    func testDecodesCostAuditSnapshotWithOptionalFieldsOmitted() throws {
        let json = """
        {
          "type": "cost_audit_snapshot",
          "snapshot": {
            "status": "unknown_future_status",
            "days": 7,
            "updatedAt": 0,
            "totals": {
              "taskCount": 0,
              "sessionCount": 0,
              "subagentCallCount": 0,
              "burnInput": 0,
              "burnOutput": 0,
              "cacheRead": 0,
              "cacheWrite": 0,
              "subagentBurnTokens": 0,
              "estimatedWastedBurnTokens": 0,
              "wasteRatio": 0
            },
            "byAgent": [],
            "behaviorInsights": [],
            "topTasks": []
          }
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
        guard case let .costAuditSnapshot(snapshot) = message else {
            return XCTFail("expected .costAuditSnapshot, got \(message)")
        }

        XCTAssertEqual(snapshot.status, .idle)
        XCTAssertNil(snapshot.totals.costUsd)
        XCTAssertNil(snapshot.errorMessage)
        XCTAssertTrue(snapshot.topTasks.isEmpty)
    }

    func testEncodesCostAuditRefreshClientMessage() throws {
        let withParamsData = try JSONEncoder().encode(IpcClientMessage.costAuditRefresh(days: 30, sync: true))
        let withParams = try XCTUnwrap(try JSONSerialization.jsonObject(with: withParamsData) as? [String: Any])
        XCTAssertEqual(withParams["type"] as? String, "cost_audit_refresh")
        XCTAssertEqual(withParams["days"] as? Int, 30)
        XCTAssertEqual(withParams["sync"] as? Bool, true)

        let defaultsData = try JSONEncoder().encode(IpcClientMessage.costAuditRefresh(days: nil, sync: nil))
        let defaults = try XCTUnwrap(try JSONSerialization.jsonObject(with: defaultsData) as? [String: Any])
        XCTAssertEqual(defaults["type"] as? String, "cost_audit_refresh")
        XCTAssertNil(defaults["days"])
        XCTAssertNil(defaults["sync"])
    }

    @MainActor
    func testPulseStoreHandlesCostAuditSnapshotAndPreservesAcrossDisconnect() {
        let store = PulseStore(userDefaults: UserDefaults(suiteName: "CostAuditProtocolTests-\(UUID().uuidString)") ?? .standard)
        XCTAssertNil(store.costAudit)

        let readySnapshot = CostAuditSnapshot(
            status: .ready,
            days: 7,
            updatedAt: 1_759_260_900_000,
            totals: CostAuditTotals(taskCount: 3, burnInput: 10_000, burnOutput: 2_000)
        )
        store.handle(.costAuditSnapshot(readySnapshot))
        XCTAssertEqual(store.costAudit, readySnapshot)

        store.handleConnectionStatusChanged(false)
        XCTAssertEqual(store.costAudit, readySnapshot, "断开重连不应清空已有耗能解剖缓存")

        store.handleConnectionStatusChanged(true)
        store.refreshCostAudit(days: 14, sync: true)
        XCTAssertEqual(store.costAudit?.status, .analyzing)
        XCTAssertEqual(store.costAudit?.days, 14)
        XCTAssertEqual(store.costAudit?.totals.burnInput, 10_000)
    }

    @MainActor
    func testCostAuditAndWorkshopAgentNamesAndUnifiedLayerTerms() {
        // 1) 效率策略紧凑胶囊命名：6 个 Agent 均不截断
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "claude"), "Claude")
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "claude-code"), "Claude")
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "dsh"), "DeepSeek")
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "deepseek-harness"), "DeepSeek")
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "copilot"), "Copilot")
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "github-copilot"), "Copilot")
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "workbuddy"), "WorkBuddy")
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "codex"), "Codex")
        XCTAssertEqual(HarnessWorkshopView.compactAgentName(for: "gemini"), "Gemini")

        // 2) 耗能解剖品牌展示名：dsh -> DeepSeek, copilot -> Copilot
        XCTAssertEqual(CostAuditView.agentDisplayName(for: "dsh"), "DeepSeek")
        XCTAssertEqual(CostAuditView.agentDisplayName(for: "deepseek"), "DeepSeek")
        XCTAssertEqual(CostAuditView.agentDisplayName(for: "copilot"), "Copilot")
        XCTAssertEqual(CostAuditView.agentDisplayName(for: "github-copilot"), "Copilot")

        // 3) L1 / L2 / L3 术语零重叠
        XCTAssertEqual(AssetExportKind.l1Rule.label, "规范手册")
        XCTAssertEqual(AssetExportKind.l2Skill.label, "可执行脚本")
        XCTAssertEqual(AssetExportKind.l3Hook.label, "命令拦截")

        let handbookItem = ManagedArtifactItem(
            id: "skill-link:claude-code",
            category: .handbookSkill,
            title: "vigil-handbook 软链接",
            targetPath: "/Users/dev/.claude/skills/vigil-handbook",
            displayPath: "~/.claude/skills/vigil-handbook"
        )
        let scriptItemById = ManagedArtifactItem(
            id: "managed-skill:swift-check",
            category: .handbookSkill,
            title: "Swift 校验脚本",
            targetPath: "/Users/dev/.vigil/skills/swift-check/run.sh",
            displayPath: "~/.vigil/skills/swift-check/run.sh"
        )
        let scriptItemByPath = ManagedArtifactItem(
            id: "skill-link:vigil-lint",
            category: .handbookSkill,
            title: "vigil-lint",
            targetPath: "/Users/dev/.claude/skills/vigil-lint",
            displayPath: "~/.claude/skills/vigil-lint"
        )

        XCTAssertFalse(ManagedArtifactsView.isExecutableScriptArtifact(handbookItem))
        XCTAssertEqual(ManagedArtifactsView.handbookSkillTagMeta(for: handbookItem)?.title, "托管手册")
        XCTAssertTrue(ManagedArtifactsView.isExecutableScriptArtifact(scriptItemById))
        XCTAssertEqual(ManagedArtifactsView.handbookSkillTagMeta(for: scriptItemById)?.title, "工作流 Skill")
        XCTAssertTrue(ManagedArtifactsView.isExecutableScriptArtifact(scriptItemByPath))
        XCTAssertEqual(ManagedArtifactsView.handbookSkillTagMeta(for: scriptItemByPath)?.title, "工作流 Skill")
    }

    func testDecodesGuardrailScorecardOpportunitiesAndSessionHygieneIdleMinutes() throws {
        let json = """
        {
          "type": "cost_audit_snapshot",
          "snapshot": {
            "status": "ready",
            "days": 7,
            "updatedAt": 1759260900000,
            "totals": {
              "taskCount": 5,
              "sessionCount": 2,
              "subagentCallCount": 1,
              "burnInput": 50000,
              "burnOutput": 8000,
              "cacheRead": 210000,
              "cacheWrite": 12000,
              "subagentBurnTokens": 9000,
              "estimatedWastedBurnTokens": 11000,
              "wasteRatio": 0.19
            },
            "byAgent": [],
            "behaviorInsights": [],
            "topTasks": [],
              "guardrailScorecard": {
              "totalIntercepts": 6,
              "repeatLargeReadIntercepts": 3,
              "runawayCommandIntercepts": 2,
              "errorLoopBrakeIntercepts": 1,
              "interactiveHangIntercepts": 4,
              "secretGuardIntercepts": 2,
              "worktreeClobberIntercepts": 1,
              "coldCacheHandoffCount": 2,
              "savedReadBytes": 491520,
              "estimatedSavedTokens": 128000,
              "estimatedSavedMinutes": 4.5,
              "recentHits": [
                {
                  "hitId": "hit-1",
                  "timestamp": 1759260850000,
                  "agent": "pi",
                  "projectKey": "/Users/dev/agentBuild",
                  "ruleId": "repeat_large_read",
                  "targetLabel": "PulseStore.swift (182 KB)",
                  "actionLabel": "拦停重复通读大文件",
                  "savedBytes": 186368,
                  "estimatedSavedTokens": 46592
                }
              ]
            },
            "guardrailOpportunities": [
              {
                "guardId": "repeat_large_read",
                "historicalCount": 7,
                "affectedTaskCount": 3,
                "estimatedSaveableTokens": 92000,
                "sampleDetail": "CostAuditView.swift"
              },
              {
                "guardId": "runaway_command",
                "historicalCount": 4,
                "affectedTaskCount": 2,
                "estimatedSaveableTokens": 31000
              },
              {
                "guardId": "cold_cache_alert",
                "historicalCount": 2,
                "affectedTaskCount": 2,
                "estimatedSaveableTokens": 140000,
                "sampleDetail": "闲置 14 分钟后继续追问"
              }
            ]
          }
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
        guard case let .costAuditSnapshot(snapshot) = message else {
            return XCTFail("expected .costAuditSnapshot, got \(message)")
        }

        let scorecard = try XCTUnwrap(snapshot.guardrailScorecard)
        XCTAssertEqual(scorecard.totalIntercepts, 6)
        XCTAssertEqual(scorecard.repeatLargeReadIntercepts, 3)
        XCTAssertEqual(scorecard.runawayCommandIntercepts, 2)
        XCTAssertEqual(scorecard.errorLoopBrakeIntercepts, 1)
        XCTAssertEqual(scorecard.interactiveHangIntercepts, 4)
        XCTAssertEqual(scorecard.secretGuardIntercepts, 2)
        XCTAssertEqual(scorecard.worktreeClobberIntercepts, 1)
        XCTAssertEqual(scorecard.coldCacheHandoffCount, 2)
        XCTAssertEqual(scorecard.savedReadBytes, 491_520)
        XCTAssertEqual(scorecard.estimatedSavedTokens, 128_000)
        XCTAssertEqual(scorecard.estimatedSavedMinutes, 4.5, accuracy: 0.001)
        XCTAssertEqual(scorecard.recentHits.count, 1)
        XCTAssertEqual(scorecard.recentHits[0].id, "hit-1")
        XCTAssertEqual(scorecard.recentHits[0].savedBytes, 186_368)

        // 兼容旧版 daemon JSON（缺省新字段时安全降级为 0）
        let legacyScorecard = try JSONDecoder().decode(
            EfficiencyGuardScorecard.self,
            from: Data(#"{"totalIntercepts":2,"runawayCommandIntercepts":2}"#.utf8)
        )
        XCTAssertEqual(legacyScorecard.interactiveHangIntercepts, 0)
        XCTAssertEqual(legacyScorecard.secretGuardIntercepts, 0)
        XCTAssertEqual(legacyScorecard.worktreeClobberIntercepts, 0)

        let opps = try XCTUnwrap(snapshot.guardrailOpportunities)
        XCTAssertEqual(opps.count, 3)
        XCTAssertEqual(opps[0].id, "repeat_large_read")
        XCTAssertEqual(opps[0].historicalCount, 7)
        XCTAssertEqual(opps[0].sampleDetail, "CostAuditView.swift")
        XCTAssertNil(opps[1].sampleDetail)

        let hygieneJson = """
        {
          "sessionId": "sess-cold-1",
          "level": "watch",
          "headline": "长对话已变冷",
          "summary": "闲置 18 分钟，续聊将从头重算",
          "reasons": [
            {
              "code": "idle_cache_cold",
              "severity": "warn",
              "label": "长对话闲置变冷",
              "detail": "约 165K 上下文已闲置 18 分钟"
            }
          ],
          "idleMinutes": 18
        }
        """
        let hygiene = try JSONDecoder().decode(SessionHygieneReport.self, from: Data(hygieneJson.utf8))
        XCTAssertEqual(hygiene.idleMinutes, 18)

        let legacyHygieneJson = """
        {
          "sessionId": "sess-legacy",
          "level": "healthy",
          "headline": "正常",
          "summary": "健康"
        }
        """
        let legacyHygiene = try JSONDecoder().decode(SessionHygieneReport.self, from: Data(legacyHygieneJson.utf8))
        XCTAssertNil(legacyHygiene.idleMinutes)
    }

    @MainActor
    func testCostAuditViewOffscreenRenderingWithGuardrailScorecardAndOpportunities() {
        let suiteName = "CostAuditProtocolTests.Render.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/cost-audit-render-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        let nav = SettingsNavigationModel(
            initialTab: .savingsAndCleanup,
            initialWorkshopSubtab: .costAndHygiene
        )

        let snapshot = CostAuditSnapshot(
            status: .ready,
            days: 7,
            updatedAt: 1_759_260_900_000,
            totals: CostAuditTotals(
                taskCount: 8,
                sessionCount: 3,
                subagentCallCount: 2,
                burnInput: 120_000,
                burnOutput: 18_000,
                cacheRead: 640_000,
                cacheWrite: 32_000,
                subagentBurnTokens: 21_000,
                estimatedWastedBurnTokens: 26_000,
                wasteRatio: 0.188,
                costUsd: 1.05
            ),
            byAgent: [
                CostAuditAgentRow(agent: "pi", taskCount: 5, burnInput: 80_000, burnOutput: 12_000, cacheRead: 420_000),
                CostAuditAgentRow(agent: "claude-code", taskCount: 3, burnInput: 40_000, burnOutput: 6_000, cacheRead: 220_000),
            ],
            guardrailScorecard: EfficiencyGuardScorecard(
                totalIntercepts: 4,
                repeatLargeReadIntercepts: 2,
                runawayCommandIntercepts: 1,
                errorLoopBrakeIntercepts: 1,
                coldCacheHandoffCount: 1,
                savedReadBytes: 312_000,
                estimatedSavedTokens: 78_000,
                estimatedSavedMinutes: 3.2,
                recentHits: [
                    EfficiencyGuardHitItem(
                        hitId: "hit-render-1",
                        timestamp: 1_759_260_850_000,
                        agent: "pi",
                        ruleId: "repeat_large_read",
                        targetLabel: "PulseStore.swift",
                        actionLabel: "拦停重复通读大文件",
                        savedBytes: 184_000,
                        estimatedSavedTokens: 46_000
                    ),
                ]
            ),
            guardrailOpportunities: [
                EfficiencyGuardOpportunity(
                    guardId: "repeat_large_read",
                    historicalCount: 5,
                    affectedTaskCount: 2,
                    estimatedSaveableTokens: 60_000,
                    sampleDetail: "PulseStore.swift"
                ),
            ]
        )
        store.handle(.costAuditSnapshot(snapshot))

        let view = CostAuditView(store: store, navigation: nav, showPageHeader: true)
            .frame(width: 780)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 780, height: 960)
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 200)
    }

    func testCostFindingActionStateAndSuggestionRespectEnabledGuardrailsAndPlaybooks() {
        // 1. 跨子代理重读不归「自动护栏」管，绝不再催促去开「拦截重复读取大文件」
        XCTAssertEqual(
            CostAuditView.resolveActionState(
                kind: "subagent_redundancy",
                actionKind: "enable_playbook",
                recommendedPlaybookId: "disjoint-parallel-subagents",
                preventRunawayCommandEnabled: true,
                coldCacheAlertEnabled: true,
                enabledPlaybookIds: []
            ),
            .enablePlaybook(playbookId: "disjoint-parallel-subagents", buttonTitle: "去配置效率约定")
        )
        XCTAssertEqual(
            CostAuditView.resolveActionState(
                kind: "subagent_redundancy",
                actionKind: "enable_playbook",
                recommendedPlaybookId: "disjoint-parallel-subagents",
                preventRunawayCommandEnabled: true,
                coldCacheAlertEnabled: true,
                enabledPlaybookIds: ["disjoint-parallel-subagents"]
            ),
            .playbookActive(badgeTitle: "效率约定已启用")
        )
        let cleanedSubagentTip = CostAuditView.resolveSuggestionText(
            kind: "subagent_redundancy",
            rawText: "开启「拦截重复通读大文件」护栏，或在并行拆分任务时为每个子任务指定独立文件，避免反复重读同一份代码。",
            preventRunawayCommandEnabled: true,
            coldCacheAlertEnabled: true
        )
        XCTAssertFalse(cleanedSubagentTip.contains("拦截重复通读大文件"))
        XCTAssertTrue(cleanedSubagentTip.hasPrefix("并行拆分任务时"))

        // 2. 长对话变冷提醒：已开启时静默标注，未开启时给跳转按钮
        XCTAssertEqual(
            CostAuditView.resolveActionState(
                kind: "cache_cliff",
                actionKind: nil,
                recommendedPlaybookId: nil,
                preventRunawayCommandEnabled: true,
                coldCacheAlertEnabled: true,
                enabledPlaybookIds: []
            ),
            .guardrailActive(badgeTitle: "变冷提醒已开启")
        )
        XCTAssertEqual(
            CostAuditView.resolveActionState(
                kind: "cache_cliff",
                actionKind: nil,
                recommendedPlaybookId: nil,
                preventRunawayCommandEnabled: true,
                coldCacheAlertEnabled: false,
                enabledPlaybookIds: []
            ),
            .enableGuardrail(buttonTitle: "去「自动护栏」开启提醒")
        )
        let activeCacheTip = CostAuditView.resolveSuggestionText(
            kind: "cache_cliff",
            rawText: "对话变长且停顿超过 10 分钟后，继续追问会从头重算整段历史，耗时和消耗都会大涨；开启上方提醒后，灵动岛会提示一键复制摘要开新对话。",
            preventRunawayCommandEnabled: true,
            coldCacheAlertEnabled: true
        )
        XCTAssertFalse(activeCacheTip.contains("开启上方提醒后"))
        XCTAssertTrue(activeCacheTip.contains("已开启变冷提醒"))

        // 3. 反复报错空转：联动 preventRunawayCommandEnabled
        XCTAssertEqual(
            CostAuditView.resolveActionState(
                kind: "rework_trap_tax",
                actionKind: nil,
                recommendedPlaybookId: nil,
                preventRunawayCommandEnabled: true,
                coldCacheAlertEnabled: false,
                enabledPlaybookIds: []
            ),
            .guardrailActive(badgeTitle: "自动护栏已开启")
        )
        XCTAssertEqual(
            CostAuditView.resolveActionState(
                kind: "rework_trap_tax",
                actionKind: nil,
                recommendedPlaybookId: nil,
                preventRunawayCommandEnabled: false,
                coldCacheAlertEnabled: false,
                enabledPlaybookIds: []
            ),
            .enableGuardrail(buttonTitle: "去「自动护栏」开启拦截")
        )
    }

    @MainActor
    func testCostAuditScorecardThreeOrthogonalColumnsAllStates() {
        // 1. 有拦截次数时：列 1 仅拼装非零分项且不推算分钟数；列 2 缓存效率永不被挤掉；列 3 展示已归档上下文
        let activeCard = EfficiencyGuardScorecard(
            totalIntercepts: 6,
            repeatLargeReadIntercepts: 0,
            runawayCommandIntercepts: 2,
            errorLoopBrakeIntercepts: 1,
            coldCacheHandoffCount: 3,
            interactiveHangIntercepts: 2,
            secretGuardIntercepts: 1,
            worktreeClobberIntercepts: 0
        )
        let archivedAblation = ContextAblationSnapshot(
            totalAlwaysInPromptTokens: 12_400,
            zombieCount: 2,
            zombieEstimatedTokens: 3_500,
            archivedCount: 4
        )
        let activePresentation = CostAuditView.resolveScorecardPresentation(
            scorecard: activeCard,
            cacheHitPct: 84,
            actionableWasteTokens: 18_000,
            ablation: archivedAblation,
            activeGuardCount: 8,
            selectedDays: 7
        )
        XCTAssertEqual(activePresentation.stopLoss.title, "自动止损拦截")
        XCTAssertEqual(activePresentation.stopLoss.value, "6 次")
        XCTAssertEqual(activePresentation.stopLoss.tone, .positive)
        XCTAssertEqual(activePresentation.stopLoss.subtitle, "慢搜 2 · 挂死 2 · 止损 1 · 凭据 1")

        XCTAssertEqual(activePresentation.cacheReuse.title, "缓存复用效率")
        XCTAssertEqual(activePresentation.cacheReuse.value, "命中 84%")
        XCTAssertEqual(activePresentation.cacheReuse.tone, .positive)
        XCTAssertEqual(activePresentation.cacheReuse.badgeTitle, "换窗 3 次")
        XCTAssertEqual(activePresentation.cacheReuse.subtitle, "可优化 18.0k tok")

        XCTAssertEqual(activePresentation.contextSlimming.title, "常驻上下文瘦身")
        XCTAssertEqual(activePresentation.contextSlimming.value, "已归档 4 份")
        XCTAssertEqual(activePresentation.contextSlimming.tone, .warning)
        XCTAssertEqual(activePresentation.contextSlimming.subtitle, "仍有 2 份闲置可清理")

        // 2. 0 拦截 + 有活跃护栏 + 低缓存命中 + 有僵尸技能可省
        let zeroCard = EfficiencyGuardScorecard()
        let zombieAblation = ContextAblationSnapshot(
            totalAlwaysInPromptTokens: 15_000,
            zombieCount: 3,
            zombieEstimatedTokens: 4_200,
            archivedCount: 0
        )
        let zombiePresentation = CostAuditView.resolveScorecardPresentation(
            scorecard: zeroCard,
            cacheHitPct: 55,
            actionableWasteTokens: 0,
            ablation: zombieAblation,
            activeGuardCount: 6,
            selectedDays: 14
        )
        XCTAssertEqual(zombiePresentation.stopLoss.value, "0 次")
        XCTAssertEqual(zombiePresentation.stopLoss.tone, .neutral)
        XCTAssertEqual(zombiePresentation.stopLoss.subtitle, "守护中 · 已开启 6 项护栏")
        XCTAssertEqual(zombiePresentation.cacheReuse.value, "命中 55%")
        XCTAssertEqual(zombiePresentation.cacheReuse.tone, .warning)
        XCTAssertEqual(zombiePresentation.cacheReuse.subtitle, "近 14 天缓存稳定")
        XCTAssertEqual(zombiePresentation.contextSlimming.value, "可省 4.2k tok")
        XCTAssertEqual(zombiePresentation.contextSlimming.tone, .warning)
        XCTAssertEqual(zombiePresentation.contextSlimming.subtitle, "发现 3 份闲置文件")

        // 3. 状态精简 & 未扫描状态 & 无开启护栏
        let leanAblation = ContextAblationSnapshot(
            totalAlwaysInPromptTokens: 2_800,
            zombieCount: 0,
            zombieEstimatedTokens: 0,
            archivedCount: 0
        )
        let leanPresentation = CostAuditView.resolveScorecardPresentation(
            scorecard: zeroCard,
            cacheHitPct: nil,
            actionableWasteTokens: 0,
            ablation: leanAblation,
            activeGuardCount: 0,
            selectedDays: 7
        )
        XCTAssertEqual(leanPresentation.stopLoss.subtitle, "开启自动护栏后实时止损")
        XCTAssertEqual(leanPresentation.cacheReuse.value, "待统计")
        XCTAssertEqual(leanPresentation.contextSlimming.value, "状态精简")
        XCTAssertEqual(leanPresentation.contextSlimming.subtitle, "常驻 2.8k tok")

        let nilAblationPresentation = CostAuditView.resolveScorecardPresentation(
            scorecard: zeroCard,
            cacheHitPct: nil,
            actionableWasteTokens: 0,
            ablation: nil,
            activeGuardCount: 2,
            selectedDays: 7
        )
        XCTAssertEqual(nilAblationPresentation.contextSlimming.value, "待扫描")
        XCTAssertEqual(nilAblationPresentation.contextSlimming.subtitle, "扫描闲置规则与技能")
    }

    func testCostAuditDecodesOptionalExactActionableAndCacheCliffTokens() throws {
        let totalsJson = """
        {
          "taskCount": 2,
          "estimatedWastedBurnTokens": 50000,
          "actionableWastedBurnTokens": 12000,
          "cacheCliffBurnTokens": 38000
        }
        """
        let decodedTotals = try JSONDecoder().decode(CostAuditTotals.self, from: Data(totalsJson.utf8))
        XCTAssertEqual(decodedTotals.actionableWastedBurnTokens, 12000)
        XCTAssertEqual(decodedTotals.cacheCliffBurnTokens, 38000)

        let taskJson = """
        {
          "taskId": "task-exact-1",
          "estimatedWastedBurnTokens": 10000,
          "actionableWastedBurnTokens": 4000,
          "cacheCliffBurnTokens": 6000
        }
        """
        let decodedTask = try JSONDecoder().decode(TaskCostUnit.self, from: Data(taskJson.utf8))
        XCTAssertEqual(decodedTask.actionableWastedBurnTokens, 4000)
        XCTAssertEqual(decodedTask.cacheCliffBurnTokens, 6000)

        let legacyTotals = try JSONDecoder().decode(CostAuditTotals.self, from: Data("{}".utf8))
        XCTAssertNil(legacyTotals.actionableWastedBurnTokens)
        XCTAssertNil(legacyTotals.cacheCliffBurnTokens)
    }
}
