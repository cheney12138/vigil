import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class ApprovalDecisionBriefTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "ApprovalDecisionBriefTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    // MARK: - InteractionRequest + Brief

    func testInteractionRequestDecodesFullBriefAndLegacyWithoutBrief() throws {
        let withBriefJson = """
        {
          "requestId": "req-brief-1",
          "kind": "permission",
          "agentType": "claude-code",
          "sessionId": "sess-1",
          "cwd": "/Users/dev/agentBuild",
          "projectName": "agentBuild",
          "toolName": "Bash",
          "createdAt": 1759260000000,
          "expiresAt": 1759260060000,
          "command": "rm -rf dist && git push --force origin main",
          "reason": "清理产物并强推",
          "brief": {
            "riskLevel": "high",
            "headline": "删除 dist 目录并强推远端分支",
            "factors": ["不可逆删除", "强推远端"],
            "targets": ["dist", "origin/main"],
            "riskHighlights": ["rm -rf dist", "git push --force"],
            "allowPattern": {
              "pattern": "git status",
              "displayLabel": "git status"
            },
            "denyRuleSuggestion": {
              "regexPattern": "git\\\\s+push\\\\s+--force",
              "displayLabel": "git push --force",
              "reason": "禁止强制覆盖远端分支历史"
            },
            "extraFutureField": "ignored"
          }
        }
        """

        let fullRequest = try JSONDecoder().decode(InteractionRequest.self, from: Data(withBriefJson.utf8))
        XCTAssertEqual(fullRequest.requestId, "req-brief-1")
        let brief = try XCTUnwrap(fullRequest.brief)
        XCTAssertEqual(brief.riskLevel, .high)
        XCTAssertEqual(brief.headline, "删除 dist 目录并强推远端分支")
        XCTAssertEqual(brief.factors, ["不可逆删除", "强推远端"])
        XCTAssertEqual(brief.targets, ["dist", "origin/main"])
        XCTAssertEqual(brief.riskHighlights, ["rm -rf dist", "git push --force"])
        XCTAssertEqual(brief.allowPattern?.pattern, "git status")
        XCTAssertEqual(brief.allowPattern?.displayLabel, "git status")
        XCTAssertEqual(brief.denyRuleSuggestion?.regexPattern, "git\\s+push\\s+--force")
        XCTAssertEqual(brief.denyRuleSuggestion?.displayLabel, "git push --force")
        XCTAssertEqual(brief.denyRuleSuggestion?.reason, "禁止强制覆盖远端分支历史")
        XCTAssertNil(brief.activeConflicts, "未提供 activeConflicts 时应向后兼容为 nil")

        // 旧版 Daemon 不发送 brief：必须平稳解码为 nil
        let legacyJson = """
        {
          "requestId": "req-legacy-1",
          "kind": "permission",
          "agentType": "pi",
          "sessionId": "sess-2",
          "cwd": "/Users/dev/agentBuild",
          "projectName": "agentBuild",
          "toolName": "bash",
          "createdAt": 1759260000000,
          "expiresAt": 0,
          "command": "npm test"
        }
        """
        let legacyRequest = try JSONDecoder().decode(InteractionRequest.self, from: Data(legacyJson.utf8))
        XCTAssertNil(legacyRequest.brief)

        // 未知 riskLevel 宽容回落为 .medium
        let unknownRiskJson = """
        {
          "riskLevel": "extreme_future",
          "headline": "未知风险级别测试"
        }
        """
        let tolerantBrief = try JSONDecoder().decode(ApprovalDecisionBrief.self, from: Data(unknownRiskJson.utf8))
        XCTAssertEqual(tolerantBrief.riskLevel, .medium)
        XCTAssertEqual(tolerantBrief.factors, [])
        XCTAssertEqual(tolerantBrief.targets, [])
        XCTAssertEqual(tolerantBrief.riskHighlights, [])
        XCTAssertNil(tolerantBrief.activeConflicts)
    }

    func testApprovalDecisionBriefDecodesActiveConflictsAndDefaultsNilWhenMissing() throws {
        let withConflictsJson = """
        {
          "riskLevel": "high",
          "headline": "修改正在被其他 Agent 编辑的源文件",
          "factors": ["跨 Agent 文件冲突"],
          "targets": ["src/app.ts"],
          "riskHighlights": [],
          "activeConflicts": [
            {
              "filePath": "src/app.ts",
              "fileName": "app.ts",
              "conflictingAgents": ["Codex", "Claude Code"]
            },
            {
              "filePath": "src/domain/types.ts",
              "conflictingAgents": ["Pi"]
            }
          ]
        }
        """

        let briefWithConflicts = try JSONDecoder().decode(
            ApprovalDecisionBrief.self,
            from: Data(withConflictsJson.utf8)
        )
        let conflicts = try XCTUnwrap(briefWithConflicts.activeConflicts)
        XCTAssertEqual(conflicts.count, 2)
        XCTAssertEqual(conflicts[0], ApprovalFileConflictHint(
            filePath: "src/app.ts",
            fileName: "app.ts",
            conflictingAgents: ["Codex", "Claude Code"]
        ))
        XCTAssertEqual(conflicts[1].filePath, "src/domain/types.ts")
        XCTAssertEqual(conflicts[1].fileName, "types.ts")
        XCTAssertEqual(conflicts[1].conflictingAgents, ["Pi"])

        let withoutConflictsJson = """
        {
          "riskLevel": "low",
          "headline": "运行只读测试"
        }
        """
        let legacyBrief = try JSONDecoder().decode(
            ApprovalDecisionBrief.self,
            from: Data(withoutConflictsJson.utf8)
        )
        XCTAssertNil(legacyBrief.activeConflicts)

        let conflictDetail = FileConflictDetail(
            filePath: "src/app.ts",
            fileName: "app.ts",
            sessionIds: ["s1", "s2"],
            agentLabels: ["Claude", "Codex"]
        )
        let busyConflictWs = WorkspaceSummary(
            id: "ws-conflict",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            isBusy: true,
            fileConflicts: [conflictDetail]
        )
        let idleConflictWs = WorkspaceSummary(
            id: "ws-idle",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            isBusy: false,
            fileConflicts: [conflictDetail]
        )
        let busyCleanWs = WorkspaceSummary(
            id: "ws-clean",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            isBusy: true,
            fileConflicts: []
        )
        XCTAssertTrue(busyConflictWs.hasActiveFileConflict)
        XCTAssertFalse(idleConflictWs.hasActiveFileConflict)
        XCTAssertFalse(busyCleanWs.hasActiveFileConflict)
    }

    // MARK: - InteractionResponse Persist Deny Rule

    func testInteractionResponseEncodesPersistDenyRuleAndOmitsNilOptionals() throws {
        let withRule = IpcClientMessage.interactionResponse(
            InteractionResponse(
                requestId: "req-deny-rule",
                action: .deny,
                reason: "禁止强推",
                persistDenyRule: true,
                denyRulePattern: "git\\s+push\\s+--force"
            )
        )
        let withRuleData = try JSONEncoder().encode(withRule)
        let withRuleObj = try decodeJsonObject(try XCTUnwrap(String(data: withRuleData, encoding: .utf8)))
        XCTAssertEqual(withRuleObj["type"] as? String, "interaction_response")
        let withRuleBody = try XCTUnwrap(withRuleObj["response"] as? [String: Any])
        XCTAssertEqual(withRuleBody["requestId"] as? String, "req-deny-rule")
        XCTAssertEqual(withRuleBody["action"] as? String, "deny")
        XCTAssertEqual(withRuleBody["reason"] as? String, "禁止强推")
        XCTAssertEqual(withRuleBody["persistDenyRule"] as? Bool, true)
        XCTAssertEqual(withRuleBody["denyRulePattern"] as? String, "git\\s+push\\s+--force")

        let plainAllow = IpcClientMessage.interactionResponse(
            InteractionResponse(requestId: "req-allow-plain", action: .allow)
        )
        let plainData = try JSONEncoder().encode(plainAllow)
        let plainObj = try decodeJsonObject(try XCTUnwrap(String(data: plainData, encoding: .utf8)))
        let plainBody = try XCTUnwrap(plainObj["response"] as? [String: Any])
        XCTAssertNil(plainBody["persistDenyRule"], "nil 的 persistDenyRule 不应序列化进 JSON")
        XCTAssertNil(plainBody["denyRulePattern"], "nil 的 denyRulePattern 不应序列化进 JSON")
    }

    // MARK: - ServerMessage Snapshot & ApprovalAuditUpdate

    func testServerMessageDecodesApprovalAuditInSnapshotAndUpdate() throws {
        let snapshotJson = """
        {
          "type": "snapshot",
          "sessions": [],
          "approvalAudit": {
            "records": [
              {
                "id": "aud-1",
                "ts": 1759260100000,
                "agentType": "claude-code",
                "projectName": "agentBuild",
                "cwd": "/Users/dev/agentBuild",
                "toolName": "Bash",
                "command": "npm test",
                "headline": "运行测试套件",
                "riskLevel": "low",
                "outcome": "auto_allow",
                "matchedPattern": "npm test"
              }
            ],
            "activeRules": [
              {
                "ruleKey": "rk-1",
                "sessionId": "sess-1",
                "agentType": "claude-code",
                "projectName": "agentBuild",
                "toolName": "Bash",
                "pattern": "npm test",
                "displayLabel": "npm test",
                "hitCount": 3,
                "createdAt": 1759260000000
              }
            ],
            "ts": 1759260105000
          },
          "ts": 1759260105000
        }
        """

        let snapshotMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(snapshotJson.utf8))
        guard case let .snapshot(_, _, _, _, _, _, _, _, approvalAudit, _, _, _, _, _, ts) = snapshotMsg else {
            return XCTFail("expected .snapshot, got \(snapshotMsg)")
        }
        XCTAssertEqual(ts, 1_759_260_105_000)
        let snapshotAudit = try XCTUnwrap(approvalAudit)
        XCTAssertEqual(snapshotAudit.records.count, 1)
        XCTAssertEqual(snapshotAudit.records.first?.outcome, .autoAllow)
        XCTAssertEqual(snapshotAudit.records.first?.riskLevel, .low)
        XCTAssertEqual(snapshotAudit.activeRules.count, 1)
        XCTAssertEqual(snapshotAudit.activeRules.first?.id, "sess-1::rk-1")
        XCTAssertEqual(snapshotAudit.activeRules.first?.hitCount, 3)

        let updateJson = """
        {
          "type": "approval_audit_update",
          "audit": {
            "records": [
              {
                "id": "aud-2",
                "ts": 1759260200000,
                "agentType": "pi",
                "projectName": "agentBuild",
                "cwd": "/Users/dev/agentBuild",
                "toolName": "bash",
                "command": "git push --force",
                "headline": "强制推送远端分支",
                "riskLevel": "high",
                "outcome": "deny_and_rule",
                "ruleId": "custom-deny-1",
                "reason": "禁止强推"
              },
              {
                "id": "aud-3",
                "ts": 1759260150000,
                "agentType": "codex",
                "projectName": "agentBuild",
                "cwd": "/Users/dev/agentBuild",
                "toolName": "bash",
                "headline": "未来未知结果枚举",
                "riskLevel": "future_level",
                "outcome": "future_outcome"
              }
            ],
            "activeRules": [],
            "ts": 1759260200000
          },
          "lastRuleNotice": "已写入拦截底线：git push --force",
          "ts": 1759260200000
        }
        """

        let updateMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(updateJson.utf8))
        guard case let .approvalAuditUpdate(audit, notice, updateTs) = updateMsg else {
            return XCTFail("expected .approvalAuditUpdate, got \(updateMsg)")
        }
        XCTAssertEqual(updateTs, 1_759_260_200_000)
        XCTAssertEqual(notice, "已写入拦截底线：git push --force")
        XCTAssertEqual(audit.records.count, 2)
        XCTAssertEqual(audit.records[0].outcome, .denyAndRule)
        XCTAssertEqual(audit.records[0].ruleId, "custom-deny-1")
        XCTAssertEqual(audit.records[1].riskLevel, .medium)
        XCTAssertEqual(audit.records[1].outcome, .fallbackNative)
    }

    // MARK: - PulseStore Integration & Outbound Commands

    @MainActor
    func testPulseStoreUpdatesApprovalAuditAndSendsAuditCommands() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )

        XCTAssertEqual(store.approvalAudit, .empty)
        XCTAssertNil(store.lastApprovalRuleNotice)

        let audit = ApprovalAuditSnapshot(
            records: [
                ApprovalAuditRecord(
                    id: "rec-1",
                    ts: 1_759_260_300_000,
                    agentType: "claude-code",
                    projectName: "agentBuild",
                    cwd: "/Users/dev/agentBuild",
                    toolName: "Bash",
                    command: "npm run typecheck",
                    headline: "运行 TypeScript 类型检查",
                    riskLevel: .low,
                    outcome: .alwaysAllow,
                    matchedPattern: "npm run typecheck"
                )
            ],
            activeRules: [
                SessionAlwaysAllowRuleSummary(
                    ruleKey: "rk-typecheck",
                    sessionId: "sess-a",
                    agentType: "claude-code",
                    projectName: "agentBuild",
                    toolName: "Bash",
                    pattern: "npm run typecheck",
                    displayLabel: "npm run typecheck",
                    hitCount: 2,
                    createdAt: 1_759_260_250_000
                )
            ],
            ts: 1_759_260_300_000
        )

        store.handle(.approvalAuditUpdate(
            audit: audit,
            lastRuleNotice: "已为本会话记住安全同类放行：npm run typecheck",
            ts: 1_759_260_300_000
        ))

        XCTAssertEqual(store.approvalAudit, audit)
        XCTAssertEqual(store.lastApprovalRuleNotice, "已为本会话记住安全同类放行：npm run typecheck")

        store.refreshApprovalAudit()
        let refreshObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(refreshObj["type"] as? String, "approval_audit_refresh")

        store.revokeAlwaysAllowRule(sessionId: "sess-a", ruleKey: "rk-typecheck")
        let revokeObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(revokeObj["type"] as? String, "revoke_always_allow_rule")
        XCTAssertEqual(revokeObj["sessionId"] as? String, "sess-a")
        XCTAssertEqual(revokeObj["ruleKey"] as? String, "rk-typecheck")
        XCTAssertEqual(revokeObj["clearAll"] as? Bool, false)

        store.clearAllAlwaysAllowRules()
        let clearObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(clearObj["type"] as? String, "revoke_always_allow_rule")
        XCTAssertNil(clearObj["sessionId"])
        XCTAssertNil(clearObj["ruleKey"])
        XCTAssertEqual(clearObj["clearAll"] as? Bool, true)
    }

    @MainActor
    func testBriefCardAndAutomationAuditSettingsRenderOffscreenAt760pt() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        let highRequest = InteractionRequest(
            requestId: "req-ui-high",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-ui",
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild",
            toolName: "Bash",
            createdAt: 1_759_260_000_000,
            expiresAt: 0,
            command: "rm -rf dist && git push --force origin main",
            reason: "需要确认危险命令",
            brief: ApprovalDecisionBrief(
                riskLevel: .high,
                headline: "删除产物并强推远端分支",
                factors: ["不可逆删除", "强推远端"],
                targets: ["dist", "origin/main"],
                riskHighlights: ["rm -rf dist", "git push --force"],
                allowPattern: nil,
                denyRuleSuggestion: ApprovalDenyRuleSuggestion(
                    regexPattern: "git\\s+push\\s+--force",
                    displayLabel: "git push --force",
                    reason: "禁止强推"
                ),
                activeConflicts: [
                    ApprovalFileConflictHint(
                        filePath: "src/a.ts",
                        fileName: "a.ts",
                        conflictingAgents: ["Codex"]
                    ),
                    ApprovalFileConflictHint(
                        filePath: "src/b.ts",
                        fileName: "b.ts",
                        conflictingAgents: ["Claude"]
                    ),
                    ApprovalFileConflictHint(
                        filePath: "src/c.ts",
                        fileName: "c.ts",
                        conflictingAgents: ["Pi"]
                    ),
                ]
            )
        )
        let cardView = InteractionPromptCard(store: store, requests: [highRequest])
            .frame(width: 440)
            .environment(store)
            .environment(\.colorScheme, .dark)
        let cardRenderer = ImageRenderer(content: cardView)
        cardRenderer.scale = 2.0
        XCTAssertNotNil(cardRenderer.cgImage)

        store.handle(.approvalAuditUpdate(
            audit: ApprovalAuditSnapshot(
                records: [
                    ApprovalAuditRecord(
                        id: "rec-ui-1",
                        ts: 1_759_260_300_000,
                        agentType: "claude-code",
                        projectName: "agentBuild",
                        cwd: "/Users/dev/agentBuild",
                        toolName: "Bash",
                        command: "npm test",
                        headline: "运行测试套件",
                        riskLevel: .low,
                        outcome: .autoAllow,
                        matchedPattern: "npm test"
                    )
                ],
                activeRules: [
                    SessionAlwaysAllowRuleSummary(
                        ruleKey: "rk-ui",
                        sessionId: "sess-ui",
                        agentType: "claude-code",
                        projectName: "agentBuild",
                        toolName: "Bash",
                        pattern: "npm test",
                        displayLabel: "npm test",
                        hitCount: 1,
                        createdAt: 1_759_260_200_000
                    )
                ],
                ts: 1_759_260_300_000
            ),
            lastRuleNotice: "已为本会话记住安全同类放行：npm test",
            ts: 1_759_260_300_000
        ))

        let settingsView = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            initialTab: .toolsAndRuntime
        )
        .frame(width: 760, height: 820)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)
        let settingsRenderer = ImageRenderer(content: settingsView)
        settingsRenderer.scale = 2.0
        let settingsImage = try XCTUnwrap(settingsRenderer.cgImage)
        XCTAssertEqual(settingsImage.width, 760 * 2)
        XCTAssertEqual(settingsImage.height, 820 * 2)
    }

    // MARK: - LocalApprovalBriefAnalyzer

    func testLocalAnalyzerCompoundGitCommitSuppressesAllowAndReadOnlyFactor() {
        let brief = LocalApprovalBriefAnalyzer.analyze(
            command: #"git add -A && git commit -m "feat: add Vigil ATC upgrades and longer summary message" && git status --short && git log -n 2 --oneline"#,
            toolName: "Allow stage and commit Vigil ATC upgrades?",
            reason: nil,
            cwd: "/Users/dev/agentBuild"
        )

        XCTAssertEqual(brief.riskLevel, .medium)
        XCTAssertEqual(brief.headline, "把本地改动提交到 Git 仓库")
        XCTAssertFalse(brief.headline.localizedCaseInsensitiveContains("allow"))
        XCTAssertFalse(brief.factors.contains("纯只读"), "非低危命令绝不应混入纯只读因子")
        XCTAssertTrue(brief.factors.contains("写入本地仓库"))
        XCTAssertTrue(brief.factors.contains("准备提交全部改动"))
        XCTAssertFalse(brief.targets.contains { $0.contains("feat: add Vigil ATC upgrades") })
    }

    func testLocalAnalyzerCompoundForcePushIsHighRiskAndHighlightsDangerousSegment() {
        let brief = LocalApprovalBriefAnalyzer.analyze(
            command: "git status && git push --force origin main",
            toolName: "Allow git push?",
            reason: nil,
            cwd: "/Users/dev/agentBuild"
        )

        XCTAssertEqual(brief.riskLevel, .high)
        XCTAssertEqual(brief.headline, "强制推送代码到远程仓库")
        XCTAssertFalse(brief.factors.contains("纯只读"), "高危命令绝不应混入纯只读因子")
        XCTAssertTrue(brief.factors.contains("强制推送"))
        XCTAssertTrue(brief.riskHighlights.contains("git push --force origin main"))
        XCTAssertEqual(brief.targets, ["origin", "main"])
    }

    func testLocalAnalyzerSwiftTestIsLowRiskChineseBrief() {
        let brief = LocalApprovalBriefAnalyzer.analyze(
            command: "swift test --package-path macos",
            toolName: "Allow running tests?",
            reason: nil,
            cwd: "/Users/dev/agentBuild"
        )

        XCTAssertEqual(brief.riskLevel, .low)
        XCTAssertEqual(brief.headline, "运行项目测试套件")
        XCTAssertTrue(brief.factors.contains("测试与校验"))
        XCTAssertTrue(brief.riskHighlights.isEmpty)
    }

    func testLocalAnalyzerEmptyCommandNeverLeaksEnglishAllowTemplate() {
        let brief = LocalApprovalBriefAnalyzer.analyze(
            command: nil,
            toolName: "Allow something mysterious?",
            reason: nil,
            cwd: nil
        )

        XCTAssertEqual(brief.riskLevel, .medium)
        XCTAssertEqual(brief.headline, "请求授权执行操作")
        XCTAssertFalse(brief.headline.localizedCaseInsensitiveContains("allow"))
    }

    @MainActor
    func testNativeAxCardWithoutServerBriefRendersViaEffectiveBriefFallback() {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        let nativeAxRequest = InteractionRequest(
            requestId: "\(PulseStore.nativeAxRequestPrefix)test-fallback",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "sess-ax",
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild",
            toolName: "Allow stage and commit Vigil ATC upgrades?",
            createdAt: 1_759_260_000_000,
            expiresAt: 0,
            command: "git status && git push --force origin main",
            reason: nil,
            questions: [
                InteractionQuestionItem(
                    question: "Allow stage and commit Vigil ATC upgrades?",
                    options: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                    isMultiSelect: false
                )
            ],
            brief: nil
        )
        let cardView = InteractionPromptCard(store: store, requests: [nativeAxRequest])
            .frame(width: 440)
            .environment(store)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: cardView)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)
    }
    func testApprovalCommandExcerptFocusesOnMatchedDangerousFragmentInLongScript() {
        let longCommand = """
        sleep 60; cd /tmp && mtskills fetchdata detail 165887 2>/dev/null | python3 -c "
        import sys, json
        raw = sys.stdin.read()
        print(raw[:80])
        "; echo "=== 隔离安装核对"; rm -rf /tmp/esd-verify && mtskills install exp-strategy-dashboard --target-dir /tmp/esd-verify
        """
        let req = InteractionRequest(
            requestId: "req-excerpt-1",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-1",
            cwd: "/Users/dev/proj",
            projectName: "proj",
            toolName: "bash",
            createdAt: 1000,
            expiresAt: 61000,
            command: longCommand,
            reason: "Vigil 高危拦截（非 Pi 原生弹窗）",
            origin: .vigilPolicyHook,
            presentationMode: .policyGate,
            policyRuleLabel: "内置高危命令门禁"
        )
        let noisyBrief = ApprovalDecisionBrief(
            riskLevel: .medium,
            headline: "执行工作区命令",
            riskHighlights: ["sleep 60", "mtskills fetchdata detail 165887 2>/dev/null"]
        )

        let excerpt = ApprovalCommandExcerptBuilder.build(
            command: longCommand,
            request: req,
            persistedRules: [],
            brief: noisyBrief
        )
        XCTAssertTrue(excerpt.isExcerpted)
        XCTAssertEqual(excerpt.segments.count, 1)
        let seg = excerpt.segments[0]
        XCTAssertTrue(seg.hasLeadingEllipsis)
        XCTAssertTrue(seg.hasTrailingEllipsis)
        XCTAssertTrue(seg.text.contains("rm -rf /tmp/esd-verify"))
        XCTAssertFalse(seg.text.contains("sleep 60"))
        XCTAssertEqual(seg.startLine, 5)
        let nsSeg = seg.text as NSString
        let highlightedTexts = seg.highlightRanges.map { nsSeg.substring(with: $0) }
        XCTAssertEqual(highlightedTexts, ["rm -rf /tmp/esd-verify"])
    }

    func testApprovalCommandExcerptUsesPersistedPolicyRuleRegexAndKeepsShortCommandFull() {
        let rule = PersistedCommandGuardSummary(
            id: "vigil-preset-confirm-git-push",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: #"\bgit\s+push\b"#,
            action: "confirm",
            reason: "推送代码到远程仓库前需人工确认",
            enabled: true,
            hitCount: 0
        )
        let longPush = "cd /Users/dev/work/very-long-repository-name && npm run check:purity && npm run typecheck && git push origin feature/awesome-tour && echo done-all-checks"
        let longReq = InteractionRequest(
            requestId: "req-excerpt-2",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "sess-1",
            cwd: "/Users/dev/work/repo",
            projectName: "repo",
            toolName: "run_command",
            createdAt: 1000,
            expiresAt: 61000,
            command: longPush,
            reason: "【全局门禁 · vigil-preset-confirm-git-push】推送代码到远程仓库前需人工确认",
            origin: .vigilPolicyHook,
            presentationMode: .policyGate,
            policyRuleLabel: "vigil-preset-confirm-git-push"
        )
        let excerpt = ApprovalCommandExcerptBuilder.build(
            command: longPush,
            request: longReq,
            persistedRules: [rule],
            brief: nil
        )
        XCTAssertTrue(excerpt.isExcerpted)
        XCTAssertEqual(excerpt.segments.count, 1)
        let seg = excerpt.segments[0]
        XCTAssertTrue(seg.hasLeadingEllipsis)
        XCTAssertTrue(seg.text.contains("git push"))
        let nsSeg = seg.text as NSString
        XCTAssertEqual(seg.highlightRanges.map { nsSeg.substring(with: $0) }, ["git push"])

        let shortReq = InteractionRequest(
            requestId: "req-excerpt-3",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "sess-1",
            cwd: "/Users/dev/work/repo",
            projectName: "repo",
            toolName: "run_command",
            createdAt: 1000,
            expiresAt: 61000,
            command: "git push origin main",
            reason: "【全局门禁 · vigil-preset-confirm-git-push】推送代码到远程仓库前需人工确认",
            origin: .vigilPolicyHook,
            presentationMode: .policyGate,
            policyRuleLabel: "vigil-preset-confirm-git-push"
        )
        let shortExcerpt = ApprovalCommandExcerptBuilder.build(
            command: "git push origin main",
            request: shortReq,
            persistedRules: [rule],
            brief: nil
        )
        XCTAssertFalse(shortExcerpt.isExcerpted)
        XCTAssertEqual(shortExcerpt.segments.first?.text, "git push origin main")
        XCTAssertEqual(shortExcerpt.fullHighlightRanges.count, 1)
    }

    func testApprovalCommandExcerptSplitsMultipleDistantHitsWithoutHidingSecond() {
        let filler = String(repeating: "echo step && ", count: 14)
        let cmd = "git reset --hard HEAD~1 && \(filler)rm -rf ./dist && echo end"
        let req = InteractionRequest(
            requestId: "req-excerpt-4",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-1",
            cwd: "/Users/dev/proj",
            projectName: "proj",
            toolName: "bash",
            createdAt: 1000,
            expiresAt: 61000,
            command: cmd,
            reason: "高危终端命令确认"
        )
        let excerpt = ApprovalCommandExcerptBuilder.build(
            command: cmd,
            request: req,
            persistedRules: [],
            brief: nil
        )
        XCTAssertTrue(excerpt.isExcerpted)
        XCTAssertEqual(excerpt.segments.count, 2)
        XCTAssertTrue(excerpt.segments[0].text.contains("git reset --hard HEAD~1"))
        XCTAssertTrue(excerpt.segments[1].text.contains("rm -rf ./dist"))
    }

    func testLocalAnalyzerOutboundCurlNamesTargetHostAndFallsBackForVariableUrl() {
        let compoundBrief = LocalApprovalBriefAnalyzer.analyze(
            command: #"cd /tmp/demo-repo && git push origin HEAD 2>&1 | grep -iE "error|fatal|rejected|denied" | head -3; curl -s -m 150 -X POST "https://api.example.com/sync?id=1" -H "Content-Type: application/json" -d '{"ok":true}'"#,
            toolName: "bash",
            reason: nil,
            cwd: "/Users/dev/proj"
        )
        XCTAssertEqual(compoundBrief.riskLevel, .high)
        XCTAssertEqual(compoundBrief.headline, "向 api.example.com 发送数据")
        XCTAssertTrue(compoundBrief.factors.contains("外发数据"))
        XCTAssertTrue(compoundBrief.riskHighlights.contains { $0.contains("curl -s -m 150 -X POST") })

        let fallbackBrief = LocalApprovalBriefAnalyzer.analyze(
            command: #"curl -X POST "$TARGET_URL" -d '{"ok":true}'"#,
            toolName: "bash",
            reason: nil,
            cwd: "/Users/dev/proj"
        )
        XCTAssertEqual(fallbackBrief.riskLevel, .high)
        XCTAssertEqual(fallbackBrief.headline, "向外部网络发送数据")
    }

    func testApprovalCommandExcerptMergesPolicyGateAndTruncatedHighRiskBriefHighlights() throws {
        let rule = PersistedCommandGuardSummary(
            id: "vigil-preset-confirm-git-push",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: #"\bgit\s+push\b"#,
            action: "confirm",
            reason: "推送代码到远程仓库前需人工确认",
            enabled: true,
            hitCount: 0
        )
        let curlSegment = #"curl -s -m 150 -X POST "https://api.example.com/sync" -H "Authorization: Bearer example-placeholder-token-0123456789" -d '{"ok":true}'"#
        XCTAssertGreaterThan(curlSegment.count, 120)
        let truncatedHighlight = String(curlSegment.prefix(117)) + "..."
        let compoundCmd = #"cd /Users/dev/work/demo-workspace && git push origin HEAD 2>&1 | grep -iE "error|fatal|rejected|denied" | head -3; echo "=== sync ==="; "# + curlSegment + "; echo done"

        let req = InteractionRequest(
            requestId: "req-excerpt-compound-1",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "sess-1",
            cwd: "/Users/dev/work/demo-workspace",
            projectName: "demo-workspace",
            toolName: "run_command",
            createdAt: 1000,
            expiresAt: 61000,
            command: compoundCmd,
            reason: "【全局门禁 · vigil-preset-confirm-git-push】推送代码到远程仓库前需人工确认",
            origin: .vigilPolicyHook,
            presentationMode: .policyGate,
            policyRuleLabel: "vigil-preset-confirm-git-push"
        )
        let brief = ApprovalDecisionBrief(
            riskLevel: .high,
            headline: "向 api.example.com 发送数据",
            factors: ["外发数据", "Git 推送"],
            targets: ["api.example.com"],
            riskHighlights: [truncatedHighlight]
        )

        let excerpt = ApprovalCommandExcerptBuilder.build(
            command: compoundCmd,
            request: req,
            persistedRules: [rule],
            brief: brief
        )
        XCTAssertTrue(excerpt.isExcerpted)
        XCTAssertEqual(excerpt.ruleMatchCount, 1)
        XCTAssertEqual(excerpt.incidentalHighRiskCount, 1)
        XCTAssertEqual(excerpt.totalMatchCount, 2)
        XCTAssertGreaterThanOrEqual(excerpt.segments.count, 2)
        XCTAssertEqual(excerpt.segments[0].kind, .ruleTrigger)
        XCTAssertTrue(excerpt.segments[0].text.contains("git push"))
        let firstSegNS = excerpt.segments[0].text as NSString
        XCTAssertEqual(excerpt.segments[0].highlightRanges.map { firstSegNS.substring(with: $0) }, ["git push"])

        let incidentalSeg = try XCTUnwrap(excerpt.segments.first { $0.kind == .incidentalHighRisk })
        XCTAssertTrue(incidentalSeg.text.contains("curl") && incidentalSeg.text.contains("api.example.com"))
        let incidentalSegNS = incidentalSeg.text as NSString
        XCTAssertTrue(incidentalSeg.highlightRanges.allSatisfy { incidentalSegNS.substring(with: $0).contains("curl") })

        let collapsedFooter = try XCTUnwrap(
            ApprovalCommandExcerptBuilder.footerSummary(for: excerpt, isExpanded: false)
        )
        XCTAssertTrue(collapsedFooter.contains("命中规则 1 处 · 附带高危 1 处"))

        let presentation = ApprovalHeadlinePresentation.resolve(
            request: req,
            persistedRules: [rule],
            brief: brief,
            excerpt: excerpt
        )
        XCTAssertEqual(presentation.headline, "远端推送确认")
        XCTAssertTrue(presentation.isExplicitPolicyRule)
        XCTAssertEqual(presentation.matchedRuleId, "vigil-preset-confirm-git-push")
        XCTAssertEqual(presentation.incidentalHighRiskHeadline, "向 api.example.com 发送数据")

        // 冷启动尚未同步 persistedRules 时，预设规则正则仍应精准定位 `git push` 并拆分附带高危
        let coldStartExcerpt = ApprovalCommandExcerptBuilder.build(
            command: compoundCmd,
            request: req,
            persistedRules: [],
            brief: brief
        )
        XCTAssertEqual(coldStartExcerpt.ruleMatchCount, 1)
        XCTAssertEqual(coldStartExcerpt.incidentalHighRiskCount, 1)
        XCTAssertEqual(coldStartExcerpt.segments[0].kind, .ruleTrigger)
        XCTAssertTrue(coldStartExcerpt.segments[0].text.contains("git push"))
    }

    func testShortCompoundCommandFooterReportsMixedRuleAndIncidentalCounts() throws {
        let rule = PersistedCommandGuardSummary(
            id: "vigil-preset-confirm-git-push",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: #"\bgit\s+push\b"#,
            action: "confirm",
            reason: "推送代码到远程仓库前需人工确认",
            enabled: true,
            hitCount: 0
        )
        let shortCompound = "git push && curl -X POST https://api.example.com/hook"
        let req = InteractionRequest(
            requestId: "req-short-compound",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-1",
            cwd: "/Users/dev/work/demo-workspace",
            projectName: "demo-workspace",
            toolName: "bash",
            createdAt: 1000,
            expiresAt: 61000,
            command: shortCompound,
            reason: "【全局门禁 · vigil-preset-confirm-git-push】推送代码到远程仓库前需人工确认",
            origin: .vigilPolicyHook,
            presentationMode: .policyGate,
            policyRuleLabel: "vigil-preset-confirm-git-push"
        )
        let brief = ApprovalDecisionBrief(
            riskLevel: .high,
            headline: "向 api.example.com 发送数据",
            factors: ["外发数据", "Git 推送"],
            targets: ["api.example.com"],
            riskHighlights: ["curl -X POST https://api.example.com/hook"]
        )
        let excerpt = ApprovalCommandExcerptBuilder.build(
            command: shortCompound,
            request: req,
            persistedRules: [rule],
            brief: brief
        )
        XCTAssertFalse(excerpt.isExcerpted)
        XCTAssertEqual(excerpt.ruleMatchCount, 1)
        XCTAssertEqual(excerpt.incidentalHighRiskCount, 1)
        let footer = try XCTUnwrap(
            ApprovalCommandExcerptBuilder.footerSummary(for: excerpt, isExpanded: false)
        )
        XCTAssertEqual(footer, "命中规则 1 处 · 附带高危 1 处")
    }

    func testOverlappingPolicyRuleAndHighRiskBriefDeduplicatesIncidentalWarning() {
        let forcePushRule = PersistedCommandGuardSummary(
            id: "vigil-preset-deny-force-push",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: #"\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|-f\b)"#,
            action: "confirm",
            reason: "禁止 git push -f / --force 覆盖远端历史",
            enabled: true,
            hitCount: 0
        )
        let command = "git push --force origin main"
        let req = InteractionRequest(
            requestId: "req-overlap-force-push",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "sess-1",
            cwd: "/Users/dev/work/repo",
            projectName: "repo",
            toolName: "run_command",
            createdAt: 1000,
            expiresAt: 61000,
            command: command,
            reason: "【全局门禁 · vigil-preset-deny-force-push】禁止 git push -f / --force 覆盖远端历史",
            origin: .vigilPolicyHook,
            presentationMode: .policyGate,
            policyRuleLabel: "vigil-preset-deny-force-push"
        )
        let brief = ApprovalDecisionBrief(
            riskLevel: .high,
            headline: "强制推送代码到远程仓库",
            factors: ["强制推送"],
            targets: ["origin", "main"],
            riskHighlights: ["git push --force origin main"]
        )
        let excerpt = ApprovalCommandExcerptBuilder.build(
            command: command,
            request: req,
            persistedRules: [forcePushRule],
            brief: brief
        )
        XCTAssertEqual(excerpt.ruleMatchCount, 1)
        XCTAssertEqual(excerpt.incidentalHighRiskCount, 0)
        XCTAssertEqual(excerpt.totalMatchCount, 1)

        let presentation = ApprovalHeadlinePresentation.resolve(
            request: req,
            persistedRules: [forcePushRule],
            brief: brief,
            excerpt: excerpt
        )
        XCTAssertEqual(presentation.headline, "禁止强制推送")
        XCTAssertTrue(presentation.isExplicitPolicyRule)
        XCTAssertEqual(presentation.matchedRuleId, "vigil-preset-deny-force-push")
        XCTAssertNil(presentation.incidentalHighRiskHeadline)
    }

    func testApprovalHeadlinePresentationFallsBackToBriefWhenNoExplicitRule() {
        let builtInReq = InteractionRequest(
            requestId: "req-builtin-high",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-1",
            cwd: "/Users/dev/work/repo",
            projectName: "repo",
            toolName: "bash",
            createdAt: 1000,
            expiresAt: 61000,
            command: "rm -rf /tmp/build-cache",
            reason: "Vigil 高危拦截（非 Pi 原生弹窗）",
            origin: .vigilPolicyHook,
            presentationMode: .policyGate,
            policyRuleLabel: "内置高危命令门禁"
        )
        let brief = ApprovalDecisionBrief(
            riskLevel: .high,
            headline: "递归删除目录 build-cache",
            factors: ["不可逆删除"],
            targets: ["/tmp/build-cache"],
            riskHighlights: ["rm -rf /tmp/build-cache"]
        )
        let builtInExcerpt = ApprovalCommandExcerptBuilder.build(
            command: "rm -rf /tmp/build-cache",
            request: builtInReq,
            persistedRules: [],
            brief: brief
        )
        let builtInPresentation = ApprovalHeadlinePresentation.resolve(
            request: builtInReq,
            persistedRules: [],
            brief: brief,
            excerpt: builtInExcerpt
        )
        XCTAssertEqual(builtInPresentation.headline, "递归删除目录 build-cache")
        XCTAssertFalse(builtInPresentation.isExplicitPolicyRule)
        XCTAssertNil(builtInPresentation.matchedRuleId)
        XCTAssertNil(builtInPresentation.incidentalHighRiskHeadline)

        let hostReq = InteractionRequest(
            requestId: "req-host-native",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-1",
            cwd: "/Users/dev/work/repo",
            projectName: "repo",
            toolName: "Bash",
            createdAt: 1000,
            expiresAt: 61000,
            command: "curl -X POST https://api.example.com/sync",
            reason: nil
        )
        let hostBrief = ApprovalDecisionBrief(
            riskLevel: .high,
            headline: "向 api.example.com 发送数据",
            factors: ["外发数据"],
            targets: ["api.example.com"],
            riskHighlights: ["curl -X POST https://api.example.com/sync"]
        )
        let hostExcerpt = ApprovalCommandExcerptBuilder.build(
            command: "curl -X POST https://api.example.com/sync",
            request: hostReq,
            persistedRules: [],
            brief: hostBrief
        )
        let hostPresentation = ApprovalHeadlinePresentation.resolve(
            request: hostReq,
            persistedRules: [],
            brief: hostBrief,
            excerpt: hostExcerpt
        )
        XCTAssertEqual(hostPresentation.headline, "向 api.example.com 发送数据")
        XCTAssertFalse(hostPresentation.isExplicitPolicyRule)
        XCTAssertNil(hostPresentation.matchedRuleId)
        XCTAssertNil(hostPresentation.incidentalHighRiskHeadline)
    }

    @MainActor
    func testExplicitRuleWithIncidentalHighRiskCardRendersOffscreen() {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        let compoundCmd = #"cd /Users/dev/work/demo-workspace && git push origin HEAD 2>&1 | head -3; curl -s -X POST "https://api.example.com/sync" -d '{"ok":true}'"#
        let req = InteractionRequest(
            requestId: "req-ui-mixed-rule",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "sess-ui",
            cwd: "/Users/dev/work/demo-workspace",
            projectName: "demo-workspace",
            toolName: "run_command",
            createdAt: 1_759_260_000_000,
            expiresAt: 0,
            command: compoundCmd,
            reason: "【全局门禁 · vigil-preset-confirm-git-push】推送代码到远程仓库前需人工确认",
            brief: ApprovalDecisionBrief(
                riskLevel: .high,
                headline: "向 api.example.com 发送数据",
                factors: ["外发数据", "Git 推送"],
                targets: ["api.example.com"],
                riskHighlights: [#"curl -s -X POST "https://api.example.com/sync" -d '{"ok":true}'"#],
                denyRuleSuggestion: ApprovalDenyRuleSuggestion(
                    regexPattern: #"\bcurl\b"#,
                    displayLabel: "curl/wget 外发数据",
                    reason: "禁止外发数据"
                ),
                reversibility: .irreversibleExternal
            ),
            origin: .vigilPolicyHook,
            presentationMode: .policyGate,
            policyRuleLabel: "vigil-preset-confirm-git-push"
        )
        let cardView = InteractionPromptCard(store: store, requests: [req])
            .frame(width: 440)
            .environment(store)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: cardView)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)
    }
}

private final class SentJsonRecorder: @unchecked Sendable {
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
