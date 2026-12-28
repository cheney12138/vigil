import Foundation
import XCTest

@testable import AgentPulseNotch

final class ProjectRetrospectiveProtocolTests: XCTestCase {
    private func decodeServerMessage(_ json: String) throws -> IpcServerMessage {
        let data = try XCTUnwrap(json.data(using: .utf8))
        return try JSONDecoder().decode(IpcServerMessage.self, from: data)
    }

    private func encodeClientMessageToObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        let obj = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(obj as? [String: Any])
    }

    // MARK: - 1. Full retrospective_snapshot Decoding

    func testDecodesFullRetrospectiveSnapshotPayload() throws {
        let json = """
        {
          "type": "retrospective_snapshot",
          "ts": 1760000900000,
          "lastActionMessage": "已采纳并写入项目规矩",
          "lastActionOk": true,
          "lastAdoptedAssetId": "asset-retro-1",
          "snapshot": {
            "runningProjectKey": "proj-vigil",
            "lastError": null,
            "updatedAt": 1760000899000,
            "projects": [
              {
                "projectKey": "proj-vigil",
                "projectName": "agentBuild",
                "projectCwd": "/Users/dev/agentBuild",
                "sessionCount": 14,
                "turnCount": 128,
                "debugEpisodeCount": 6,
                "correctionCount": 4,
                "hotspotFiles": [
                  "macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift",
                  "src/daemon/server.ts"
                ],
                "lastActiveAt": 1760000800000,
                "lastRetrospectiveAt": 1760000700000,
                "pendingItemCount": 3,
                "adoptedItemCount": 1,
                "hasNewActivitySinceLastRun": true,
                "isGitRepo": true
              }
            ],
            "reportsByProjectKey": {
              "proj-vigil": {
                "reportId": "report-vigil-001",
                "projectKey": "proj-vigil",
                "projectName": "agentBuild",
                "projectCwd": "/Users/dev/agentBuild",
                "generatedAt": 1760000895000,
                "modelId": "claude-sonnet-4-5",
                "dossierStats": {
                  "sessionCount": 14,
                  "turnCount": 128,
                  "debugEpisodeCount": 6,
                  "correctionEpisodeCount": 4,
                  "hotspotFileCount": 9
                },
                "executiveSummary": "近期高频故障集中在 Swift 枚举与 TS 协议字段漂移，以及沙箱构建缓存路径权限问题。",
                "recurringThemes": [
                  "Swift 与 TS IPC 字段对齐校验缺失",
                  "未禁用沙箱模块缓存导致 swift test 失败"
                ],
                "filteredHallucinationCount": 2,
                "usage": {
                  "promptTokens": 4200,
                  "completionTokens": 1150,
                  "totalTokens": 5350
                },
                "violatedExistingRules": [
                  {
                    "ruleExcerpt": "改动完成后必须通过 npm run typecheck 和对应 npx vitest run",
                    "sourceFile": "AGENTS.md",
                    "violationSummary": "有 2 次会话修改适配器后未先跑 typecheck 即汇报完成",
                    "suggestion": "在交付前强制执行 typecheck 与定向 vitest"
                  }
                ],
                "items": [
                  {
                    "itemId": "item-playbook-1",
                    "category": "troubleshooting_playbook",
                    "exportKind": "feature_brief",
                    "title": "Swift 沙箱 Clang ModuleCache 权限排障",
                    "problemStatement": "直接运行 swift test 偶发 module cache 写入失败",
                    "rootCause": "默认缓存目录受沙箱限制不可写",
                    "solutionBody": "显式传入 TMPDIR=/tmp 与 CLANG_MODULE_CACHE_PATH=/tmp/vigil-clang-cache 并附带 --disable-sandbox",
                    "antiPattern": "盲目清理 DerivedData 或反复重试默认 swift test",
                    "affectedFiles": ["macos/Package.swift"],
                    "impactSummary": "避免每次构建排查耗时 3-5 分钟",
                    "confidence": 0.94,
                    "evidenceRefs": [
                      {
                        "episodeId": "ep-debug-1",
                        "date": "2026-12-10",
                        "summary": "切换 /tmp 缓存路径后单测立即通过"
                      }
                    ],
                    "status": "pending"
                  },
                  {
                    "itemId": "item-redline-2",
                    "category": "engineering_redline",
                    "exportKind": "l1_rule",
                    "title": "严禁跳过 ProtocolModels 与 TS 契约双向核对",
                    "problemStatement": "新增 IPC 字段时仅改单端导致静默解码回退默认值",
                    "rootCause": "缺少协议字段逐一比对清单",
                    "solutionBody": "修改 IPC 契约时必须同步更新 src/domain 类型与 macOS ProtocolModels 并补齐编解码单测",
                    "antiPattern": "仅凭记忆手写 JSON 字段名",
                    "affectedFiles": [
                      "macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift",
                      "src/domain/distillation/retrospective-types.ts"
                    ],
                    "impactSummary": "消除前后端消息字段拼写偏差",
                    "confidence": 0.91,
                    "evidenceRefs": [
                      {
                        "episodeId": "ep-corr-2",
                        "date": "2026-12-11",
                        "summary": "用户纠正枚举 rawValue 命名不一致"
                      }
                    ],
                    "status": "adopted",
                    "adoptedAssetId": "asset-retro-1",
                    "adoptedTargetPath": "~/.vigil/projects/agentBuild/rules.md",
                    "decidedAt": 1760000898000
                  },
                  {
                    "itemId": "item-skill-3",
                    "category": "executable_skill",
                    "exportKind": "l2_skill",
                    "title": "macOS 协议变更联调核验流程",
                    "problemStatement": "跨端协议变更缺少标准化验证步骤",
                    "rootCause": "测试命令分散在多个文档中",
                    "solutionBody": "按顺序运行 TS 类型检查、协议单测与 Swift 协议测试集",
                    "affectedFiles": ["macos/Tests/AgentPulseProtocolTests"],
                    "impactSummary": "每次协议发布前 2 分钟内完成回归",
                    "confidence": 0.88,
                    "evidenceRefs": [
                      {
                        "episodeId": "ep-debug-3",
                        "date": "2026-12-11",
                        "summary": "三步连跑发现 1 处可选字段兼容缺陷"
                      }
                    ],
                    "skillSteps": [
                      "核对 TS 类型与 Swift Codable 字段名",
                      "运行 npm run typecheck",
                      "运行 swift test 协议测试集"
                    ],
                    "skillTriggerHint": "当修改 IPC 消息结构或新增服务端推送类型时触发",
                    "status": "pending"
                  },
                  {
                    "itemId": "item-guard-4",
                    "category": "hard_guard",
                    "exportKind": "l3_hook",
                    "title": "禁止自动执行 git commit 或 push",
                    "problemStatement": "部分会话在收尾阶段尝试自动提交代码",
                    "rootCause": "缺少提交命令前置门禁",
                    "solutionBody": "在工作区命令门禁中拦截未经授权的 git commit / push 操作",
                    "affectedFiles": ["AGENTS.md"],
                    "impactSummary": "防止未审阅改动被误提交到主分支",
                    "confidence": 0.97,
                    "evidenceRefs": [
                      {
                        "episodeId": "ep-corr-4",
                        "date": "2026-12-12",
                        "summary": "用户明确禁止擅自 git commit"
                      }
                    ],
                    "guardKind": "commandGuard",
                    "guardAction": "deny",
                    "guardPattern": "\\bgit\\s+(commit|push)\\b",
                    "guardFiles": ["*"],
                    "blockedExample": "git commit -m 'wip'",
                    "allowedExample": "git status --short",
                    "status": "dismissed",
                    "decidedAt": 1760000899000
                  }
                ]
              }
            }
          }
        }
        """

        let msg = try decodeServerMessage(json)
        guard case let .retrospectiveSnapshot(
            snapshot,
            lastActionMessage,
            lastActionOk,
            lastAdoptedAssetId,
            ts
        ) = msg else {
            return XCTFail("Expected .retrospectiveSnapshot, got \(msg)")
        }

        XCTAssertEqual(ts, 1760000900000)
        XCTAssertEqual(lastActionMessage, "已采纳并写入项目规矩")
        XCTAssertEqual(lastActionOk, true)
        XCTAssertEqual(lastAdoptedAssetId, "asset-retro-1")
        XCTAssertEqual(snapshot.runningProjectKey, "proj-vigil")
        XCTAssertNil(snapshot.lastError)
        XCTAssertEqual(snapshot.updatedAt, 1760000899000)

        XCTAssertEqual(snapshot.projects.count, 1)
        let project = try XCTUnwrap(snapshot.projects.first)
        XCTAssertEqual(project.id, "proj-vigil")
        XCTAssertEqual(project.projectName, "agentBuild")
        XCTAssertEqual(project.projectCwd, "/Users/dev/agentBuild")
        XCTAssertEqual(project.sessionCount, 14)
        XCTAssertEqual(project.turnCount, 128)
        XCTAssertEqual(project.debugEpisodeCount, 6)
        XCTAssertEqual(project.correctionCount, 4)
        XCTAssertEqual(project.hotspotFiles.count, 2)
        XCTAssertEqual(project.pendingItemCount, 3)
        XCTAssertEqual(project.adoptedItemCount, 1)
        XCTAssertTrue(project.hasNewActivitySinceLastRun)
        XCTAssertTrue(project.isGitRepo)

        let report = try XCTUnwrap(snapshot.reportsByProjectKey["proj-vigil"])
        XCTAssertEqual(report.id, "report-vigil-001")
        XCTAssertEqual(report.modelId, "claude-sonnet-4-5")
        XCTAssertEqual(report.dossierStats.hotspotFileCount, 9)
        XCTAssertEqual(report.recurringThemes.count, 2)
        XCTAssertEqual(report.filteredHallucinationCount, 2)
        XCTAssertEqual(report.usage?.totalTokens, 5350)
        XCTAssertEqual(report.violatedExistingRules.count, 1)
        XCTAssertEqual(report.violatedExistingRules.first?.sourceFile, "AGENTS.md")

        XCTAssertEqual(report.items.count, 4)
        XCTAssertEqual(report.items[0].category, .troubleshootingPlaybook)
        XCTAssertEqual(report.items[0].status, .pending)
        XCTAssertEqual(report.items[1].category, .engineeringRedline)
        XCTAssertEqual(report.items[1].status, .adopted)
        XCTAssertEqual(report.items[1].adoptedAssetId, "asset-retro-1")
        XCTAssertEqual(report.items[2].category, .executableSkill)
        XCTAssertEqual(report.items[2].skillSteps?.count, 3)
        XCTAssertEqual(report.items[3].category, .hardGuard)
        XCTAssertEqual(report.items[3].status, .dismissed)
        XCTAssertEqual(report.items[3].guardKind, "commandGuard")
        XCTAssertEqual(report.items[3].guardAction, "deny")
        XCTAssertEqual(report.items[3].blockedExample, "git commit -m 'wip'")
        XCTAssertEqual(report.items[3].allowedExample, "git status --short")
    }

    // MARK: - 2. Tolerant Decoding for Missing Fields & Unknown Enums

    func testTolerantDecodingHandlesMissingFieldsAndUnknownEnumValues() throws {
        let json = """
        {
          "type": "retrospective_snapshot",
          "snapshot": {
            "projects": [
              {
                "projectKey": "proj-partial"
              }
            ],
            "reportsByProjectKey": {
              "proj-partial": {
                "reportId": "rep-partial",
                "items": [
                  {
                    "itemId": "item-unknown-enum",
                    "category": "future_unknown_category",
                    "status": "future_unknown_status",
                    "title": "未知枚举兼容测试"
                  }
                ]
              }
            }
          }
        }
        """

        let msg = try decodeServerMessage(json)
        guard case let .retrospectiveSnapshot(
            snapshot,
            lastActionMessage,
            lastActionOk,
            lastAdoptedAssetId,
            ts
        ) = msg else {
            return XCTFail("Expected .retrospectiveSnapshot, got \(msg)")
        }

        XCTAssertEqual(ts, 0)
        XCTAssertNil(lastActionMessage)
        XCTAssertNil(lastActionOk)
        XCTAssertNil(lastAdoptedAssetId)
        XCTAssertNil(snapshot.runningProjectKey)
        XCTAssertNil(snapshot.lastError)
        XCTAssertEqual(snapshot.updatedAt, 0)

        let project = try XCTUnwrap(snapshot.projects.first)
        XCTAssertEqual(project.projectKey, "proj-partial")
        XCTAssertEqual(project.projectName, "")
        XCTAssertEqual(project.sessionCount, 0)
        XCTAssertFalse(project.hasNewActivitySinceLastRun)

        let report = try XCTUnwrap(snapshot.reportsByProjectKey["proj-partial"])
        XCTAssertEqual(report.reportId, "rep-partial")
        XCTAssertEqual(report.items.count, 1)
        XCTAssertEqual(report.items[0].itemId, "item-unknown-enum")
        XCTAssertEqual(report.items[0].category, .engineeringRedline)
        XCTAssertEqual(report.items[0].status, .pending)
        XCTAssertEqual(report.items[0].exportKind, "l1_rule")
        XCTAssertEqual(report.items[0].confidence, 0)
        XCTAssertTrue(report.items[0].evidenceRefs.isEmpty)

        // Missing snapshot object altogether should not throw
        let emptySnapshotJson = """
        {
          "type": "retrospective_snapshot"
        }
        """
        let emptyMsg = try decodeServerMessage(emptySnapshotJson)
        guard case let .retrospectiveSnapshot(emptySnapshot, _, _, _, _) = emptyMsg else {
            return XCTFail("Expected .retrospectiveSnapshot for empty payload")
        }
        XCTAssertTrue(emptySnapshot.projects.isEmpty)
        XCTAssertTrue(emptySnapshot.reportsByProjectKey.isEmpty)
    }

    // MARK: - 3. Snapshot Decoding With and Without projectRetrospective

    func testSnapshotDecodesWithAndWithoutProjectRetrospective() throws {
        let withRetroJson = """
        {
          "type": "snapshot",
          "ts": 1760000123000,
          "sessions": [],
          "projectRetrospective": {
            "projects": [
              {
                "projectKey": "proj-a",
                "projectName": "Alpha",
                "sessionCount": 5,
                "turnCount": 42,
                "debugEpisodeCount": 2,
                "correctionCount": 1,
                "hotspotFiles": ["Sources/App.swift"],
                "lastActiveAt": 1760000100000,
                "pendingItemCount": 2,
                "adoptedItemCount": 0,
                "hasNewActivitySinceLastRun": true,
                "isGitRepo": true
              }
            ],
            "reportsByProjectKey": {},
            "runningProjectKey": "proj-a",
            "updatedAt": 1760000120000
          }
        }
        """

        let withRetroMsg = try decodeServerMessage(withRetroJson)
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, _, decodedRetro, _, _, _, ts) = withRetroMsg else {
            return XCTFail("Expected .snapshot with projectRetrospective")
        }
        XCTAssertEqual(ts, 1760000123000)
        let retro = try XCTUnwrap(decodedRetro)
        XCTAssertEqual(retro.runningProjectKey, "proj-a")
        XCTAssertEqual(retro.projects.first?.projectName, "Alpha")

        let legacySnapshotJson = """
        {
          "type": "snapshot",
          "ts": 1760000124000,
          "sessions": []
        }
        """

        let legacyMsg = try decodeServerMessage(legacySnapshotJson)
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, _, legacyRetro, _, _, _, legacyTs) = legacyMsg else {
            return XCTFail("Expected .snapshot without projectRetrospective")
        }
        XCTAssertEqual(legacyTs, 1760000124000)
        XCTAssertNil(legacyRetro)
    }

    // MARK: - 4. Client Message Encoding

    func testEncodesRetrospectiveClientMessages() throws {
        let listObj = try encodeClientMessageToObject(.retrospectiveList)
        XCTAssertEqual(listObj["type"] as? String, "retrospective_list")
        XCTAssertEqual(listObj.count, 1)

        let runWithForceObj = try encodeClientMessageToObject(
            .retrospectiveRun(projectKey: "proj-vigil", force: true)
        )
        XCTAssertEqual(runWithForceObj["type"] as? String, "retrospective_run")
        XCTAssertEqual(runWithForceObj["projectKey"] as? String, "proj-vigil")
        XCTAssertEqual(runWithForceObj["force"] as? Bool, true)

        let runDefaultObj = try encodeClientMessageToObject(
            .retrospectiveRun(projectKey: "proj-vigil")
        )
        XCTAssertEqual(runDefaultObj["type"] as? String, "retrospective_run")
        XCTAssertEqual(runDefaultObj["projectKey"] as? String, "proj-vigil")
        XCTAssertNil(runDefaultObj["force"])

        let adoptObj = try encodeClientMessageToObject(
            .retrospectiveDecideItem(projectKey: "proj-vigil", itemId: "item-1", action: .adopt)
        )
        XCTAssertEqual(adoptObj["type"] as? String, "retrospective_decide_item")
        XCTAssertEqual(adoptObj["projectKey"] as? String, "proj-vigil")
        XCTAssertEqual(adoptObj["itemId"] as? String, "item-1")
        XCTAssertEqual(adoptObj["action"] as? String, "adopt")

        let dismissObj = try encodeClientMessageToObject(
            .retrospectiveDecideItem(projectKey: "proj-vigil", itemId: "item-2", action: .dismiss)
        )
        XCTAssertEqual(dismissObj["type"] as? String, "retrospective_decide_item")
        XCTAssertEqual(dismissObj["projectKey"] as? String, "proj-vigil")
        XCTAssertEqual(dismissObj["itemId"] as? String, "item-2")
        XCTAssertEqual(dismissObj["action"] as? String, "dismiss")
    }

    // MARK: - 5. Markdown Report Generation

    func testMarkdownReportContainsExpectedSectionsWithoutInternalLayerAbbreviations() {
        let report = ProjectRetrospectiveReport(
            reportId: "rep-md-1",
            projectKey: "proj-vigil",
            projectName: "Vigil",
            projectCwd: "/Users/dev/agentBuild",
            generatedAt: 1760000895000,
            modelId: "claude-sonnet-4-5",
            dossierStats: RetrospectiveDossierStats(
                sessionCount: 12,
                turnCount: 96,
                debugEpisodeCount: 5,
                correctionEpisodeCount: 3,
                hotspotFileCount: 7
            ),
            executiveSummary: "本周复盘聚焦协议一致性与构建缓存稳定性。",
            recurringThemes: ["协议字段缺失同步校验", "重复读取大文件浪费上下文"],
            items: [
                RetrospectiveDeliverableItem(
                    itemId: "item-1",
                    category: .executableSkill,
                    exportKind: "l2_skill",
                    title: "协议变更联调自检",
                    problemStatement: "跨端字段对齐易遗漏",
                    rootCause: "缺乏统一验证序列",
                    solutionBody: "依次跑类型检查与协议测试",
                    antiPattern: "直接全量手改后不跑测试",
                    affectedFiles: ["ProtocolModels.swift"],
                    impactSummary: "显著降低联调返工率",
                    confidence: 0.92,
                    evidenceRefs: [
                        RetrospectiveEvidenceRef(
                            episodeId: "ep-101",
                            date: "2026-12-11",
                            summary: "补充测试后立即捕获字段拼写错误"
                        )
                    ],
                    skillSteps: ["核对 TS 类型", "运行协议单测"],
                    skillTriggerHint: "修改 IPC 模型时使用",
                    status: .adopted,
                    adoptedAssetId: "asset-1",
                    adoptedTargetPath: "~/.vigil/skills/protocol-check.md"
                ),
                RetrospectiveDeliverableItem(
                    itemId: "item-2",
                    category: .hardGuard,
                    exportKind: "l3_hook",
                    title: "阻断强制推送主分支",
                    problemStatement: "存在误推风险",
                    rootCause: "缺乏命令参数校验",
                    solutionBody: "拦截 git push --force",
                    affectedFiles: ["AGENTS.md"],
                    impactSummary: "保护主干历史安全",
                    confidence: 0.98,
                    guardKind: "commandGuard",
                    guardAction: "deny",
                    guardPattern: "\\bgit\\s+push\\b.*--force",
                    guardFiles: ["*"],
                    blockedExample: "git push --force origin main",
                    allowedExample: "git push origin feature",
                    status: .pending
                )
            ],
            violatedExistingRules: [
                ViolatedExistingRuleNote(
                    ruleExcerpt: "严禁擅自执行 git commit 或 git push",
                    sourceFile: "AGENTS.md",
                    violationSummary: "1 次自动收尾尝试执行提交",
                    suggestion: "强化提交门禁规则"
                )
            ],
            filteredHallucinationCount: 1,
            usage: RetrospectiveUsageSummary(
                promptTokens: 3000,
                completionTokens: 800,
                totalTokens: 3800
            )
        )

        let md = report.markdownReport
        XCTAssertTrue(md.contains("# Vigil · 深度复盘报告"))
        XCTAssertTrue(md.contains("/Users/dev/agentBuild"))
        XCTAssertTrue(md.contains("claude-sonnet-4-5"))
        XCTAssertTrue(md.contains("12 个会话 / 96 轮对话 / 5 次排错 / 3 次纠偏 / 7 个热点文件"))
        XCTAssertTrue(md.contains("总计 3800（输入 3000 / 输出 800）"))
        XCTAssertTrue(md.contains("已过滤 1 条无证据支撑的建议"))
        XCTAssertTrue(md.contains("## 执行摘要"))
        XCTAssertTrue(md.contains("本周复盘聚焦协议一致性与构建缓存稳定性。"))
        XCTAssertTrue(md.contains("## 高频反复问题"))
        XCTAssertTrue(md.contains("协议字段缺失同步校验"))
        XCTAssertTrue(md.contains("## 沉淀产出建议（共 2 项）"))
        XCTAssertTrue(md.contains("[可执行技能] 协议变更联调自检"))
        XCTAssertTrue(md.contains("[拦截规则] 阻断强制推送主分支"))
        XCTAssertTrue(md.contains("~/.vigil/skills/protocol-check.md"))
        XCTAssertTrue(md.contains("ep-101"))
        XCTAssertTrue(md.contains("## 已有规则违背提醒"))
        XCTAssertTrue(md.contains("AGENTS.md"))

        // Must never leak internal L1/L2/L3 terminology
        XCTAssertFalse(md.contains("L1"))
        XCTAssertFalse(md.contains("L2"))
        XCTAssertFalse(md.contains("L3"))
        XCTAssertFalse(md.contains("l1_rule"))
        XCTAssertFalse(md.contains("l2_skill"))
        XCTAssertFalse(md.contains("l3_hook"))
    }
}
