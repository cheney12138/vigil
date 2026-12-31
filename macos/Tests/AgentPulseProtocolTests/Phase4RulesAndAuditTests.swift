import ApplicationServices
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class Phase4RulesAndAuditTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "Phase4RulesAndAuditTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    // MARK: - 1. Tolerant Decoding of ApprovalAuditSnapshot & AssetCandidateSource

    func testApprovalAuditSnapshotDecodesWithAndWithoutPersistedRules() throws {
        let legacyJson = """
        {
          "records": [],
          "activeRules": [],
          "ts": 1759260300000
        }
        """
        let legacyDecoded = try JSONDecoder().decode(ApprovalAuditSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacyDecoded.records, [])
        XCTAssertEqual(legacyDecoded.activeRules, [])
        XCTAssertEqual(legacyDecoded.persistedRules, [])
        XCTAssertNil(legacyDecoded.globalPolicyPath)
        XCTAssertEqual(legacyDecoded.ts, 1_759_260_300_000)

        let fullJson = """
        {
          "records": [],
          "activeRules": [],
          "globalPolicyPath": "/Users/dev/.agentpulse/rules.json",
          "persistedRules": [
            {
              "id": "rule-1",
              "scope": "global",
              "filePath": "/Users/dev/.agentpulse/rules.json",
              "pattern": "git\\\\s+push\\\\s+--force",
              "action": "deny",
              "reason": "禁止强推远端分支",
              "enabled": true,
              "hitCount": 4
            },
            {
              "id": "rule-2",
              "scope": "private_project",
              "filePath": "/Users/dev/.agentpulse/projects/p1/rules.json",
              "projectName": "agentBuild",
              "cwd": "/Users/dev/agentBuild",
              "pattern": "mcak\\\\s+release",
              "action": "confirm",
              "reason": "发布前需确认",
              "enabled": false,
              "hitCount": 1
            },
            {
              "id": "rule-3",
              "scope": "unknown_future_scope",
              "filePath": "/tmp/rules.json",
              "pattern": "npm\\\\s+test",
              "action": "allow",
              "reason": "自动放行测试"
            }
          ],
          "ts": 1759260400000
        }
        """
        let fullDecoded = try JSONDecoder().decode(ApprovalAuditSnapshot.self, from: Data(fullJson.utf8))
        XCTAssertEqual(fullDecoded.globalPolicyPath, "/Users/dev/.agentpulse/rules.json")
        XCTAssertEqual(fullDecoded.persistedRules.count, 3)
        XCTAssertEqual(fullDecoded.persistedRules[0].scope, .global)
        XCTAssertEqual(fullDecoded.persistedRules[0].action, "deny")
        XCTAssertEqual(fullDecoded.persistedRules[0].hitCount, 4)
        XCTAssertEqual(fullDecoded.persistedRules[1].scope, .privateProject)
        XCTAssertEqual(fullDecoded.persistedRules[1].projectName, "agentBuild")
        XCTAssertEqual(fullDecoded.persistedRules[1].enabled, false)
        // Unknown scope falls back tolerantly to .global, missing enabled/hitCount default cleanly
        XCTAssertEqual(fullDecoded.persistedRules[2].scope, .global)
        XCTAssertEqual(fullDecoded.persistedRules[2].enabled, true)
        XCTAssertEqual(fullDecoded.persistedRules[2].hitCount, 0)
    }

    func testAssetCandidateSourceDecodesLiveCorrection() throws {
        let json = """
        {
          "candidateId": "cand-live-1",
          "source": "live_correction",
          "tier": "repo_rule",
          "title": "禁止直接 force push",
          "summary": "来自灵动岛实时纠偏",
          "evidenceCount": 1,
          "confidence": 0.9,
          "suggestedScope": "repo",
          "suggestedExportKind": "l1_rule",
          "suggestedTargetPath": ".agentpulse/rules.json",
          "draftContent": "rule content"
        }
        """
        let candidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(json.utf8))
        XCTAssertEqual(candidate.source, .liveCorrection)
    }

    private final class JsonLineRecorder: @unchecked Sendable {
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

    // MARK: - 2. Client IPC Messages & PulseStore Methods

    @MainActor
    func testPulseStoreEncodesPolicyRuleAndLiveCorrectionMessages() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase4-test-\(UUID().uuidString).sock")
        let recorder = JsonLineRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )

        store.upsertPolicyRule(
            scope: .privateProject,
            cwd: "/Users/dev/agentBuild",
            ruleId: "rule-custom-1",
            pattern: #"git\s+push"#,
            action: "confirm",
            reason: "推送前确认",
            enabled: true
        )
        let upsertObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(upsertObj["type"] as? String, "policy_rule_upsert")
        XCTAssertEqual(upsertObj["scope"] as? String, "private_project")
        XCTAssertEqual(upsertObj["cwd"] as? String, "/Users/dev/agentBuild")
        XCTAssertEqual(upsertObj["ruleId"] as? String, "rule-custom-1")
        XCTAssertEqual(upsertObj["pattern"] as? String, #"git\s+push"#)
        XCTAssertEqual(upsertObj["action"] as? String, "confirm")
        XCTAssertEqual(upsertObj["reason"] as? String, "推送前确认")
        XCTAssertEqual(upsertObj["enabled"] as? Bool, true)

        store.deletePolicyRule(
            filePath: "/Users/dev/.agentpulse/rules.json",
            ruleId: "rule-custom-1"
        )
        let deleteObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(deleteObj["type"] as? String, "policy_rule_delete")
        XCTAssertEqual(deleteObj["filePath"] as? String, "/Users/dev/.agentpulse/rules.json")
        XCTAssertEqual(deleteObj["ruleId"] as? String, "rule-custom-1")

        store.recordLiveCorrection(
            kind: "deny_rule",
            agent: "claude-code",
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild",
            title: "禁止跳过 lint",
            detail: "用户在灵动岛拦截 git commit --no-verify",
            command: "git commit --no-verify",
            reason: "必须通过 pre-commit 校验",
            sessionId: "sess-1"
        )
        let correctionObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(correctionObj["type"] as? String, "record_live_correction")
        XCTAssertEqual(correctionObj["kind"] as? String, "deny_rule")
        XCTAssertEqual(correctionObj["agent"] as? String, "claude-code")
        XCTAssertEqual(correctionObj["cwd"] as? String, "/Users/dev/agentBuild")
        XCTAssertEqual(correctionObj["projectName"] as? String, "agentBuild")
        XCTAssertEqual(correctionObj["title"] as? String, "禁止跳过 lint")
        XCTAssertEqual(correctionObj["detail"] as? String, "用户在灵动岛拦截 git commit --no-verify")
        XCTAssertEqual(correctionObj["command"] as? String, "git commit --no-verify")
        XCTAssertEqual(correctionObj["reason"] as? String, "必须通过 pre-commit 校验")
        XCTAssertEqual(correctionObj["sessionId"] as? String, "sess-1")
    }

    // MARK: - 3. ApprovalAuditFilter

    func testApprovalAuditFilterByRiskAndOutcome() {
        let records = [
            ApprovalAuditRecord(
                id: "1",
                ts: 100,
                agentType: "claude-code",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "git status",
                riskLevel: .low,
                outcome: .allow
            ),
            ApprovalAuditRecord(
                id: "2",
                ts: 200,
                agentType: "codex",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "npm test",
                riskLevel: .low,
                outcome: .alwaysAllow
            ),
            ApprovalAuditRecord(
                id: "3",
                ts: 300,
                agentType: "pi",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "git push",
                riskLevel: .medium,
                outcome: .autoAllow
            ),
            ApprovalAuditRecord(
                id: "4",
                ts: 400,
                agentType: "claude-code",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "rm -rf /",
                riskLevel: .high,
                outcome: .policyBlock
            ),
            ApprovalAuditRecord(
                id: "5",
                ts: 500,
                agentType: "antigravity",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "git push -f",
                riskLevel: .high,
                outcome: .denyAndRule
            ),
            ApprovalAuditRecord(
                id: "6",
                ts: 600,
                agentType: "codex",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "slow command",
                riskLevel: .medium,
                outcome: .timeout
            ),
        ]

        XCTAssertEqual(
            ApprovalAuditFilter.filter(records: records, riskFilter: .all, outcomeFilter: .all).map(\.id),
            ["1", "2", "3", "4", "5", "6"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(records: records, riskFilter: .high, outcomeFilter: .all).map(\.id),
            ["4", "5"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(records: records, riskFilter: .medium, outcomeFilter: .all).map(\.id),
            ["3", "6"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(records: records, riskFilter: .low, outcomeFilter: .allow).map(\.id),
            ["1", "2"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(records: records, riskFilter: .all, outcomeFilter: .allow).map(\.id),
            ["1", "2", "3"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(records: records, riskFilter: .all, outcomeFilter: .denyOrBlock).map(\.id),
            ["4", "5"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(records: records, riskFilter: .all, outcomeFilter: .timeout).map(\.id),
            ["6"]
        )
    }

    func testApprovalAuditFilterBySource() {
        let records = [
            ApprovalAuditRecord(
                id: "native-allow",
                ts: 100,
                agentType: "claude-code",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "ls -la",
                riskLevel: .low,
                outcome: .allow
            ),
            ApprovalAuditRecord(
                id: "native-deny",
                ts: 200,
                agentType: "codex",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "npm install foo",
                riskLevel: .medium,
                outcome: .deny
            ),
            ApprovalAuditRecord(
                id: "vigil-rule-id",
                ts: 300,
                agentType: "claude-code",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "git commit",
                riskLevel: .medium,
                outcome: .allow,
                ruleId: "rule-no-commit"
            ),
            ApprovalAuditRecord(
                id: "vigil-policy-block",
                ts: 400,
                agentType: "pi",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "rm -rf /",
                riskLevel: .high,
                outcome: .policyBlock
            ),
            ApprovalAuditRecord(
                id: "vigil-policy-confirm",
                ts: 500,
                agentType: "antigravity",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "sudo chmod 777",
                riskLevel: .high,
                outcome: .policyConfirm
            ),
            ApprovalAuditRecord(
                id: "vigil-deny-and-rule",
                ts: 600,
                agentType: "codex",
                projectName: "p1",
                cwd: "/p1",
                toolName: "Bash",
                headline: "git push -f",
                riskLevel: .high,
                outcome: .denyAndRule
            ),
        ]

        XCTAssertEqual(
            ApprovalAuditFilter.filter(
                records: records,
                riskFilter: .all,
                outcomeFilter: .all,
                sourceFilter: .all
            ).map(\.id),
            ["native-allow", "native-deny", "vigil-rule-id", "vigil-policy-block", "vigil-policy-confirm", "vigil-deny-and-rule"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(
                records: records,
                riskFilter: .all,
                outcomeFilter: .all,
                sourceFilter: .vigilPolicy
            ).map(\.id),
            ["vigil-rule-id", "vigil-policy-block", "vigil-policy-confirm", "vigil-deny-and-rule"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(
                records: records,
                riskFilter: .all,
                outcomeFilter: .all,
                sourceFilter: .hostNative
            ).map(\.id),
            ["native-allow", "native-deny"]
        )
        XCTAssertEqual(
            ApprovalAuditFilter.filter(
                records: records,
                riskFilter: .high,
                outcomeFilter: .denyOrBlock,
                sourceFilter: .vigilPolicy
            ).map(\.id),
            ["vigil-policy-block", "vigil-policy-confirm", "vigil-deny-and-rule"]
        )
    }

    @MainActor
    func testAuditRecordRowActionForVigilPolicyNativeAndEfficiencyRecords() throws {
        let vigilRuleBlocked = ApprovalAuditRecord(
            id: "row-action-vigil-block",
            ts: 100,
            agentType: "claude-code",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            toolName: "Bash",
            command: "git push --force",
            headline: "禁止强推远端分支",
            riskLevel: .high,
            outcome: .policyBlock,
            matchedPattern: #"git\s+push\s+--force"#,
            ruleId: "rule-force-push"
        )
        XCTAssertEqual(RulesAndAuditView.auditRecordRowAction(for: vigilRuleBlocked), .viewRules)

        let vigilPolicyConfirm = ApprovalAuditRecord(
            id: "row-action-vigil-confirm",
            ts: 200,
            agentType: "codex",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            toolName: "Bash",
            command: "git commit -m test",
            headline: "提交代码需确认",
            riskLevel: .medium,
            outcome: .policyConfirm
        )
        XCTAssertEqual(RulesAndAuditView.auditRecordRowAction(for: vigilPolicyConfirm), .viewRules)

        let vigilDenyAndRule = ApprovalAuditRecord(
            id: "row-action-vigil-deny-and-rule",
            ts: 250,
            agentType: "codex",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            toolName: "Bash",
            command: "rm -rf /tmp/demo",
            headline: "拒绝并写入规则",
            riskLevel: .high,
            outcome: .denyAndRule
        )
        XCTAssertEqual(RulesAndAuditView.auditRecordRowAction(for: vigilDenyAndRule), .viewRules)

        let policyBlockWithoutRuleId = ApprovalAuditRecord(
            id: "row-action-policy-block-no-id",
            ts: 280,
            agentType: "claude-code",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            toolName: "Bash",
            command: "git reset --hard",
            headline: "拦截硬重置",
            riskLevel: .high,
            outcome: .policyBlock
        )
        XCTAssertEqual(RulesAndAuditView.auditRecordRowAction(for: policyBlockWithoutRuleId), .viewRules)

        let nativeDeny = ApprovalAuditRecord(
            id: "row-action-native-deny",
            ts: 300,
            agentType: "claude-code",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            toolName: "Bash",
            command: "git push --force origin main",
            headline: "用户拒绝强制推送",
            riskLevel: .high,
            outcome: .deny
        )
        let expectedDenyDraft = try XCTUnwrap(PolicyRulePrefillBuilder.fromAuditRecord(nativeDeny))
        XCTAssertEqual(
            RulesAndAuditView.auditRecordRowAction(for: nativeDeny),
            .convertToRule(expectedDenyDraft)
        )

        let nativeAllow = ApprovalAuditRecord(
            id: "row-action-native-allow",
            ts: 400,
            agentType: "codex",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            toolName: "Bash",
            command: "npm test",
            headline: "允许运行单测",
            riskLevel: .low,
            outcome: .allow
        )
        let expectedAllowDraft = try XCTUnwrap(PolicyRulePrefillBuilder.fromAuditRecord(nativeAllow))
        XCTAssertEqual(
            RulesAndAuditView.auditRecordRowAction(for: nativeAllow),
            .convertToRule(expectedAllowDraft)
        )

        let efficiencyGuard = ApprovalAuditRecord(
            id: "row-action-efficiency",
            ts: 500,
            agentType: "claude-code",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            toolName: "Read",
            command: "README.md",
            headline: "重复读文件已拦截",
            riskLevel: .low,
            outcome: .policyBlock,
            ruleId: "efficiency_read_dedup"
        )
        XCTAssertNil(RulesAndAuditView.auditRecordRowAction(for: efficiencyGuard))

        let emptyNative = ApprovalAuditRecord(
            id: "row-action-empty",
            ts: 600,
            agentType: "codex",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            toolName: "",
            command: nil,
            headline: "",
            riskLevel: .low,
            outcome: .deny
        )
        XCTAssertNil(RulesAndAuditView.auditRecordRowAction(for: emptyNative))

        // SmartFlow / 自定义命令规则触发确认后用户点击「允许」：ruleId 为空但带 policyRuleLabel，
        // 必须归类为 Vigil 规则并展示「查看规则」，绝不误标为「原窗口确认」或提供「+ 转为规则」
        let smartFlowConfirmedAllow = ApprovalAuditRecord(
            id: "row-action-sf-guard-allow",
            ts: 700,
            agentType: "pi",
            projectName: "honour",
            cwd: "/Users/dev/honour",
            toolName: "bash",
            command: "git checkout -b feat/foo",
            headline: "执行 Git 仓库变更操作",
            riskLevel: .medium,
            outcome: .allow,
            policyRuleLabel: "sf-guard-4e96c9e3fd2d"
        )
        XCTAssertEqual(ApprovalAuditFilter.source(for: smartFlowConfirmedAllow), .vigilPolicy)
        XCTAssertEqual(RulesAndAuditView.auditRecordRowAction(for: smartFlowConfirmedAllow), .viewRules)
        XCTAssertNil(RulesAndAuditView.autoGuardAnchorId(for: smartFlowConfirmedAllow))

        // 内置自动护栏（如 git_push_release / headless_git）应映射到对应自动护栏锚点
        let builtInPushAllow = ApprovalAuditRecord(
            id: "row-action-builtin-push-allow",
            ts: 750,
            agentType: "pi",
            projectName: "honour",
            cwd: "/Users/dev/honour",
            toolName: "bash",
            command: "git push origin HEAD",
            headline: "执行 Git 仓库变更操作",
            riskLevel: .medium,
            outcome: .allow,
            policyRuleLabel: "内置推送与发版门禁",
            policyRuleSource: "git_push_release"
        )
        XCTAssertEqual(ApprovalAuditFilter.source(for: builtInPushAllow), .vigilPolicy)
        XCTAssertEqual(RulesAndAuditView.auditRecordRowAction(for: builtInPushAllow), .viewRules)
        XCTAssertEqual(
            RulesAndAuditView.autoGuardAnchorId(for: builtInPushAllow),
            SettingsNavigationModel.autoGuardGitPushReleaseAnchorId
        )
    }

    // MARK: - 4. AX Zombie Background Card Dismissal Logic

    func testShouldDismissStaleSynthesizedCardLogic() {
        // Conversation mounted & no approval card found -> stale synthesized card should dismiss (do not rearm)
        XCTAssertTrue(
            AntigravityAXApprovalBridge.shouldDismissStaleSynthesizedCard(
                wasBackgroundSynthesized: true,
                resolvedExternally: false,
                targetConversationMounted: true
            )
        )

        // Resolved externally -> always dismiss
        XCTAssertTrue(
            AntigravityAXApprovalBridge.shouldDismissStaleSynthesizedCard(
                wasBackgroundSynthesized: true,
                resolvedExternally: true,
                targetConversationMounted: false
            )
        )
        XCTAssertTrue(
            AntigravityAXApprovalBridge.shouldDismissStaleSynthesizedCard(
                wasBackgroundSynthesized: false,
                resolvedExternally: true,
                targetConversationMounted: false
            )
        )

        // Conversation failed to mount and not resolved externally -> should rearm (return false)
        XCTAssertFalse(
            AntigravityAXApprovalBridge.shouldDismissStaleSynthesizedCard(
                wasBackgroundSynthesized: true,
                resolvedExternally: false,
                targetConversationMounted: false
            )
        )

        // Physical card unresolved -> does not take stale synthesized dismissal branch
        XCTAssertFalse(
            AntigravityAXApprovalBridge.shouldDismissStaleSynthesizedCard(
                wasBackgroundSynthesized: false,
                resolvedExternally: false,
                targetConversationMounted: true
            )
        )
    }

    // MARK: - 5. S3 Navigation Upgrade & Offscreen Render

    func testSettingsPrimaryTabsExposeRulesAndAssetsDirectly() {
        XCTAssertEqual(
            SettingsTab.primaryTabs,
            [
                .islandScreen,
                .rulesAndAudit,
                .toolsAndRuntime,
                .savingsAndCleanup,
            ]
        )
        XCTAssertTrue(SettingsTab.primaryTabs.contains(.rulesAndAudit))
        XCTAssertTrue(SettingsTab.primaryTabs.contains(.savingsAndCleanup))
    }

    @MainActor
    func testRulesAndAuditTabRendersOffscreenCleanly() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-render-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        store.handle(.approvalAuditUpdate(
            audit: ApprovalAuditSnapshot(
                records: [
                    ApprovalAuditRecord(
                        id: "rec-render-1",
                        ts: 1_759_260_300_000,
                        agentType: "claude-code",
                        projectName: "agentBuild",
                        cwd: "/Users/dev/agentBuild",
                        toolName: "Bash",
                        command: "git push --force",
                        headline: "强推远端分支",
                        riskLevel: .high,
                        outcome: .policyBlock,
                        matchedPattern: "git\\s+push\\s+--force",
                        ruleId: "rule-force-push"
                    )
                ],
                activeRules: [
                    SessionAlwaysAllowRuleSummary(
                        ruleKey: "rk-render",
                        sessionId: "sess-r",
                        agentType: "codex",
                        projectName: "agentBuild",
                        toolName: "Bash",
                        pattern: "npm test",
                        displayLabel: "npm test",
                        hitCount: 3,
                        createdAt: 1_759_260_200_000
                    )
                ],
                persistedRules: [
                    PersistedCommandGuardSummary(
                        id: "rule-force-push",
                        scope: .global,
                        filePath: "/Users/dev/.agentpulse/rules.json",
                        pattern: "git\\s+push\\s+--force",
                        action: "deny",
                        reason: "禁止强推远端分支",
                        enabled: true,
                        hitCount: 2
                    )
                ],
                globalPolicyPath: "/Users/dev/.agentpulse/rules.json",
                ts: 1_759_260_300_000
            ),
            lastRuleNotice: nil,
            ts: 1_759_260_300_000
        ))

        let view = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            initialTab: .rulesAndAudit
        )
        .frame(width: 1040, height: 720)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 1040 * 2)
        XCTAssertEqual(cgImage.height, 720 * 2)
    }

    @MainActor
    func testRulesAndAuditSubtabsRenderOffscreenCleanly() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-subtabs-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        store.handle(.approvalAuditUpdate(
            audit: ApprovalAuditSnapshot(
                records: [
                    ApprovalAuditRecord(
                        id: "rec-subtab-1",
                        ts: 1_759_260_300_000,
                        agentType: "claude-code",
                        projectName: "agentBuild",
                        cwd: "/Users/dev/agentBuild",
                        toolName: "Bash",
                        command: "git push --force",
                        headline: "禁止强推远端分支",
                        riskLevel: .high,
                        outcome: .policyBlock,
                        matchedPattern: #"git\s+push\s+--force"#,
                        ruleId: "rule-force-push"
                    ),
                    ApprovalAuditRecord(
                        id: "rec-subtab-2",
                        ts: 1_759_260_350_000,
                        agentType: "codex",
                        projectName: "agentBuild",
                        cwd: "/Users/dev/agentBuild",
                        toolName: "Bash",
                        command: "npm test",
                        headline: "运行单测",
                        riskLevel: .low,
                        outcome: .allow
                    )
                ],
                activeRules: [
                    SessionAlwaysAllowRuleSummary(
                        ruleKey: "rk-subtab",
                        sessionId: "sess-subtab",
                        agentType: "codex",
                        projectName: "agentBuild",
                        toolName: "Bash",
                        pattern: "npm test",
                        displayLabel: "npm test",
                        hitCount: 2,
                        createdAt: 1_759_260_200_000
                    )
                ],
                persistedRules: [
                    PersistedCommandGuardSummary(
                        id: "rule-global-1",
                        scope: .global,
                        filePath: "/Users/dev/.agentpulse/rules.json",
                        pattern: #"git\s+push\s+--force"#,
                        action: "deny",
                        reason: "禁止 git push -f 覆盖远端历史",
                        enabled: true,
                        hitCount: 2
                    ),
                    PersistedCommandGuardSummary(
                        id: "rule-repo-1",
                        scope: .repo,
                        filePath: "/Users/dev/agentBuild/.agentpulse/rules.json",
                        projectName: "agentBuild",
                        cwd: "/Users/dev/agentBuild",
                        pattern: #"\bgit\s+(?:commit|push)\b"#,
                        action: "confirm",
                        reason: "仓库红线：严禁擅自 git commit / push，必须经人工确认",
                        enabled: true,
                        hitCount: 1
                    )
                ],
                globalPolicyPath: "/Users/dev/.agentpulse/rules.json",
                ts: 1_759_260_350_000
            ),
            lastRuleNotice: nil,
            ts: 1_759_260_350_000
        ))

        let monitor = AccessibilityTrustMonitor()
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)

        for subtab in ApprovalRulesSubtab.allCases {
            let subtabView = ScrollView(.vertical) {
                RulesAndAuditView(
                    store: store,
                    navigation: nav,
                    accessibilityMonitor: monitor,
                    initialSubtab: subtab
                )
                .padding(24)
            }
            .frame(width: 760, height: 640)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

            let renderer = ImageRenderer(content: subtabView)
            renderer.scale = 2.0
            let image = try XCTUnwrap(renderer.cgImage, "Subtab \(subtab.rawValue) failed to render")
            XCTAssertEqual(image.width, 760 * 2)
            XCTAssertEqual(image.height, 640 * 2)
        }
    }

    // MARK: - 6. BalancedGuardrailPack & ThirdPartyHookIssue

    func testBalancedGuardrailPackRulesAreValidAndUnique() {
        let rules = BalancedGuardrailPack.rules
        XCTAssertEqual(rules.count, 3)
        XCTAssertEqual(rules.map(\.id), [
            "vigil-preset-confirm-merge-to-master",
            "vigil-preset-confirm-git-push",
            "vigil-preset-confirm-release-deploy",
        ])
        XCTAssertEqual(Set(rules.map(\.id)).count, rules.count)
        for rule in rules {
            let validation = CommandGuardRegexValidator.validate(rule.pattern)
            XCTAssertTrue(validation.isValid, "Invalid preset regex for \(rule.id): \(validation.errorMessage ?? "")")
        }
        // 验证与高危自动护栏严格正交（零重叠）
        for rule in rules {
            XCTAssertEqual(
                AutoGuardOverlapClassifier.classify(
                    ruleId: rule.id,
                    pattern: rule.pattern,
                    action: rule.action,
                    dangerousCommandGuardEnabled: true
                ),
                .none,
                "BalancedGuardrailPack preset \(rule.id) should not overlap dangerous command guard"
            )
        }
    }

    func testBalancedGuardrailPackMissingRulesAndIsFullyInstalled() {
        XCTAssertEqual(BalancedGuardrailPack.missingRules(from: []).count, 3)
        XCTAssertFalse(BalancedGuardrailPack.isFullyInstalled(in: []))

        let byIdRule = PersistedCommandGuardSummary(
            id: BalancedGuardrailPack.rules[0].id,
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: "custom-different-pattern",
            action: "confirm",
            reason: "custom",
            enabled: true,
            hitCount: 0
        )
        let byPatternRule = PersistedCommandGuardSummary(
            id: "custom-user-id",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: "  \(BalancedGuardrailPack.rules[1].pattern)  ",
            action: "confirm",
            reason: "custom",
            enabled: true,
            hitCount: 0
        )

        let remaining = BalancedGuardrailPack.missingRules(from: [byIdRule, byPatternRule])
        XCTAssertEqual(remaining.map(\.id), [
            BalancedGuardrailPack.rules[2].id,
        ])
        XCTAssertFalse(BalancedGuardrailPack.isFullyInstalled(in: [byIdRule, byPatternRule]))

        let allInstalled = BalancedGuardrailPack.rules.map { preset in
            PersistedCommandGuardSummary(
                id: preset.id,
                scope: .global,
                filePath: "/Users/dev/.agentpulse/rules.json",
                pattern: preset.pattern,
                action: preset.action,
                reason: preset.reason,
                enabled: true,
                hitCount: 0
            )
        }
        XCTAssertTrue(BalancedGuardrailPack.missingRules(from: allInstalled).isEmpty)
        XCTAssertTrue(BalancedGuardrailPack.isFullyInstalled(in: allInstalled))
    }

    func testMergeToMasterPresetRegexMatchesAndExcludesExpectedCommands() throws {
        let rule = try XCTUnwrap(
            BalancedGuardrailPack.rules.first { $0.id == "vigil-preset-confirm-merge-to-master" }
        )
        let regex = try NSRegularExpression(pattern: rule.pattern)

        let mustMatch = [
            "git push origin feature/login:master",
            "git push origin dev:master",
            "git push origin HEAD:master",
            "git push origin feat/auth:refs/heads/master",
            "git push -u origin fix/123:main",
            "git push origin +dev:origin/master",
            "git push origin dev:master && echo done",
            "git merge feature/login",
            "git merge dev",
            "git merge --no-ff origin/dev",
            "git merge --squash fix/crash",
            #"git merge -m "merge dev" feature/pay"#,
            "git checkout master && git merge feature/login",
            "git -C /tmp/repo merge dev",
            "gh pr merge 42",
            "gh pr merge --squash --delete-branch",
            "glab mr merge 12",
        ]

        for command in mustMatch {
            let range = NSRange(command.startIndex..<command.endIndex, in: command)
            XCTAssertNotNil(
                regex.firstMatch(in: command, range: range),
                "Expected merge-to-master preset regex to match: \(command)"
            )
        }

        let mustNotMatch = [
            "git push origin master:master",
            "git push origin main:main",
            "git push origin refs/heads/master:refs/heads/master",
            "git push origin feature/login",
            "git push origin feature/login:feature/login",
            "git push origin dev:master-backup",
            "git merge origin/master",
            "git merge master",
            "git merge main",
            "git merge origin/main",
            "git merge upstream/master",
            "git merge --no-ff origin/master",
            #"git merge -m "sync master" origin/master"#,
            "git merge --abort",
            "git merge --continue",
            "git merge --quit",
            "git merge-base HEAD origin/master",
        ]

        for command in mustNotMatch {
            let range = NSRange(command.startIndex..<command.endIndex, in: command)
            XCTAssertNil(
                regex.firstMatch(in: command, range: range),
                "Expected merge-to-master preset regex NOT to match: \(command)"
            )
        }
    }

    func testAgentSourceStatusDecodesHookIssuesAndDefaultsEmpty() throws {
        let legacyJson = """
        {
          "id": "claude-code",
          "monitoringEnabled": true,
          "detectedOnDisk": true,
          "activeSessionCount": 1,
          "hookSupported": true,
          "hookInstalled": true,
          "hookConfigPath": "~/.claude/settings.json"
        }
        """
        let legacyStatus = try JSONDecoder().decode(AgentSourceStatus.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacyStatus.hookIssues, [])

        let withIssuesJson = """
        {
          "id": "antigravity",
          "monitoringEnabled": true,
          "detectedOnDisk": true,
          "activeSessionCount": 2,
          "hookSupported": true,
          "hookInstalled": false,
          "hookConfigPath": "~/.gemini/antigravity/settings.json",
          "hookIssues": [
            {
              "kind": "broken_binary",
              "name": "codeisland",
              "missingPath": "/usr/local/bin/codeisland-hook",
              "events": ["PreToolUse", "PostToolUse"],
              "message": "目标可执行文件不存在，可能导致每次工具调用阻塞"
            },
            {
              "kind": "coexisting_hook",
              "name": "other-guard",
              "events": ["PreToolUse"],
              "message": "检测到与其他第三方 Hook 并存，可能产生重复弹窗"
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(AgentSourceStatus.self, from: Data(withIssuesJson.utf8))
        XCTAssertEqual(decoded.hookIssues.count, 2)

        let broken = decoded.hookIssues[0]
        XCTAssertEqual(broken.kind, "broken_binary")
        XCTAssertTrue(broken.isBrokenBinary)
        XCTAssertEqual(broken.name, "codeisland")
        XCTAssertEqual(broken.missingPath, "/usr/local/bin/codeisland-hook")
        XCTAssertEqual(broken.events, ["PreToolUse", "PostToolUse"])
        XCTAssertEqual(broken.message, "目标可执行文件不存在，可能导致每次工具调用阻塞")

        let coexisting = decoded.hookIssues[1]
        XCTAssertEqual(coexisting.kind, "coexisting_hook")
        XCTAssertFalse(coexisting.isBrokenBinary)
        XCTAssertEqual(coexisting.name, "other-guard")
        XCTAssertNil(coexisting.missingPath)
        XCTAssertEqual(coexisting.events, ["PreToolUse"])
        XCTAssertEqual(coexisting.message, "检测到与其他第三方 Hook 并存，可能产生重复弹窗")
        XCTAssertNil(coexisting.configPath)
        XCTAssertEqual(coexisting.entries, [])
    }

    func testThirdPartyHookIssueDecodesConfigPathAndMatchEntriesAndLegacyDefaults() throws {
        let legacyJson = """
        {
          "kind": "broken_binary",
          "name": "legacy-hook",
          "missingPath": "/usr/local/bin/legacy-hook",
          "events": ["PreToolUse"],
          "message": "目标程序不存在"
        }
        """
        let legacyIssue = try JSONDecoder().decode(ThirdPartyHookIssue.self, from: Data(legacyJson.utf8))
        XCTAssertNil(legacyIssue.configPath)
        XCTAssertEqual(legacyIssue.entries, [])

        let fullJson = """
        {
          "kind": "broken_binary",
          "name": "codeisland",
          "missingPath": "/usr/local/bin/codeisland-hook",
          "events": ["PreToolUse", "PostToolUse"],
          "message": "目标程序已失效",
          "configPath": "~/.claude/settings.json",
          "entries": [
            {
              "eventName": "PreToolUse",
              "providerKey": "hooks",
              "jsonPath": "hooks.PreToolUse[0].hooks[0]",
              "matcher": "Bash",
              "command": "/usr/local/bin/codeisland-hook pre",
              "line": 12,
              "endLine": 19,
              "snippet": "{\\n  \\"type\\": \\"command\\",\\n  \\"command\\": \\"/usr/local/bin/codeisland-hook pre\\"\\n}",
              "missingPath": "/usr/local/bin/codeisland-hook"
            },
            {
              "eventName": "PostToolUse",
              "jsonPath": "hooks.PostToolUse[0].hooks[0]",
              "command": "/usr/local/bin/codeisland-hook post",
              "line": 28,
              "endLine": 33,
              "snippet": "{\\n  \\"command\\": \\"/usr/local/bin/codeisland-hook post\\"\\n}"
            }
          ]
        }
        """
        let fullIssue = try JSONDecoder().decode(ThirdPartyHookIssue.self, from: Data(fullJson.utf8))
        XCTAssertEqual(fullIssue.configPath, "~/.claude/settings.json")
        XCTAssertEqual(fullIssue.entries.count, 2)

        let first = fullIssue.entries[0]
        XCTAssertEqual(first.eventName, "PreToolUse")
        XCTAssertEqual(first.providerKey, "hooks")
        XCTAssertEqual(first.jsonPath, "hooks.PreToolUse[0].hooks[0]")
        XCTAssertEqual(first.matcher, "Bash")
        XCTAssertEqual(first.command, "/usr/local/bin/codeisland-hook pre")
        XCTAssertEqual(first.line, 12)
        XCTAssertEqual(first.endLine, 19)
        XCTAssertTrue(first.snippet.contains("/usr/local/bin/codeisland-hook pre"))
        XCTAssertEqual(first.missingPath, "/usr/local/bin/codeisland-hook")

        let second = fullIssue.entries[1]
        XCTAssertEqual(second.eventName, "PostToolUse")
        XCTAssertNil(second.providerKey)
        XCTAssertNil(second.matcher)
        XCTAssertNil(second.missingPath)
        XCTAssertEqual(second.line, 28)
        XCTAssertEqual(second.endLine, 33)
    }

    func testHookHealthDisplayHelperLocationSummary() {
        let singleRangeIssue = ThirdPartyHookIssue(
            kind: "broken_binary",
            name: "codeisland",
            missingPath: "/usr/local/bin/codeisland-hook",
            events: ["PreToolUse"],
            message: "失效",
            configPath: "~/.claude/settings.json",
            entries: [
                ThirdPartyHookMatchEntry(
                    eventName: "PreToolUse",
                    jsonPath: "hooks.PreToolUse[0].hooks[0]",
                    command: "/usr/local/bin/codeisland-hook",
                    line: 12,
                    endLine: 19,
                    snippet: "{\"command\": \"/usr/local/bin/codeisland-hook\"}"
                )
            ]
        )
        XCTAssertEqual(HookHealthDisplayHelper.locationSummary(for: singleRangeIssue), "PreToolUse · L12-L19")

        let multiEntryIssue = ThirdPartyHookIssue(
            kind: "broken_binary",
            name: "codeisland",
            events: ["PreToolUse", "PostToolUse"],
            message: "失效",
            entries: [
                ThirdPartyHookMatchEntry(
                    eventName: "PreToolUse",
                    jsonPath: "hooks.PreToolUse[0].hooks[0]",
                    command: "/usr/local/bin/codeisland-hook pre",
                    line: 12,
                    snippet: "{\"command\": \"/usr/local/bin/codeisland-hook pre\"}"
                ),
                ThirdPartyHookMatchEntry(
                    eventName: "PostToolUse",
                    jsonPath: "hooks.PostToolUse[0].hooks[0]",
                    command: "/usr/local/bin/codeisland-hook post",
                    line: 24,
                    snippet: "{\"command\": \"/usr/local/bin/codeisland-hook post\"}"
                ),
            ]
        )
        XCTAssertEqual(HookHealthDisplayHelper.locationSummary(for: multiEntryIssue), "PreToolUse 等 2 处 · L12")

        let legacyEventOnlyIssue = ThirdPartyHookIssue(
            kind: "coexisting_hook",
            name: "other-guard",
            events: ["PreToolUse", "Stop"],
            message: "并存提示"
        )
        XCTAssertEqual(HookHealthDisplayHelper.locationSummary(for: legacyEventOnlyIssue), "PreToolUse 等 2 个事件")
    }

    func testHookHealthDisplayHelperBuildAgentPromptContainsDetails() {
        let snippet = """
        {
          "type": "command",
          "command": "/opt/old/codeisland-hook"
        }
        """
        let issue = ThirdPartyHookIssue(
            kind: "broken_binary",
            name: "codeisland",
            missingPath: "/opt/old/codeisland-hook",
            events: ["PreToolUse"],
            message: "目标程序已失效",
            configPath: "~/.claude/settings.json",
            entries: [
                ThirdPartyHookMatchEntry(
                    eventName: "PreToolUse",
                    jsonPath: "hooks.PreToolUse[1].hooks[0]",
                    matcher: "Bash",
                    command: "/opt/old/codeisland-hook",
                    line: 42,
                    endLine: 49,
                    snippet: snippet,
                    missingPath: "/opt/old/codeisland-hook"
                )
            ]
        )

        let prompt = HookHealthDisplayHelper.buildAgentPrompt(
            sourceName: "Claude Code",
            configPath: "~/.claude/settings.json",
            issue: issue
        )

        XCTAssertTrue(prompt.contains("~/.claude/settings.json"))
        XCTAssertTrue(prompt.contains("codeisland"))
        XCTAssertTrue(prompt.contains("L42-L49"))
        XCTAssertTrue(prompt.contains("hooks.PreToolUse[1].hooks[0]"))
        XCTAssertTrue(prompt.contains("/opt/old/codeisland-hook"))
        XCTAssertTrue(prompt.contains(snippet))
    }

    @MainActor
    func testHostNativeForwardSubtabRendersWithHookIssuesOffscreenCleanly() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-hook-health-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        let brokenIssue = ThirdPartyHookIssue(
            kind: "broken_binary",
            name: "codeisland",
            missingPath: "/usr/local/bin/codeisland-hook",
            events: ["PreToolUse"],
            message: "目标程序不存在",
            configPath: "~/.claude/settings.json",
            entries: [
                ThirdPartyHookMatchEntry(
                    eventName: "PreToolUse",
                    jsonPath: "hooks.PreToolUse[0].hooks[0]",
                    matcher: "Bash",
                    command: "/usr/local/bin/codeisland-hook",
                    line: 12,
                    endLine: 19,
                    snippet: "{\n  \"type\": \"command\",\n  \"command\": \"/usr/local/bin/codeisland-hook\"\n}",
                    missingPath: "/usr/local/bin/codeisland-hook"
                )
            ]
        )
        let coexistingIssue = ThirdPartyHookIssue(
            kind: "coexisting_hook",
            name: "custom-guard",
            events: ["PreToolUse"],
            message: "并存 Hook 提示",
            configPath: "~/.codex/hooks.json",
            entries: [
                ThirdPartyHookMatchEntry(
                    eventName: "PreToolUse",
                    jsonPath: "hooks.PreToolUse[0]",
                    command: "/opt/homebrew/bin/custom-guard",
                    line: 4,
                    endLine: 8,
                    snippet: "{\n  \"command\": \"/opt/homebrew/bin/custom-guard\"\n}"
                )
            ]
        )

        store.handle(.agentSourcesUpdate(
            agentSources: [
                AgentSourceStatus(
                    id: "claude-code",
                    monitoringEnabled: true,
                    detectedOnDisk: true,
                    activeSessionCount: 1,
                    hookSupported: true,
                    hookInstalled: true,
                    hookConfigPath: "~/.claude/settings.json",
                    hookIssues: [brokenIssue]
                ),
                AgentSourceStatus(
                    id: "codex",
                    monitoringEnabled: true,
                    detectedOnDisk: true,
                    activeSessionCount: 0,
                    hookSupported: true,
                    hookInstalled: false,
                    hookConfigPath: "~/.codex/hooks.json",
                    hookIssues: [coexistingIssue]
                ),
                AgentSourceStatus(
                    id: "antigravity",
                    monitoringEnabled: true,
                    detectedOnDisk: true,
                    activeSessionCount: 1,
                    hookSupported: true,
                    hookInstalled: true,
                    hookConfigPath: "~/.gemini/antigravity"
                ),
            ],
            lastResult: SourceControlResult(
                sourceId: "claude-code",
                op: .removeThirdPartyHook,
                ok: true,
                message: "已清理失效 Hook 条目并备份原配置"
            ),
            ts: 1_759_260_500_000
        ))

        let monitor = AccessibilityTrustMonitor()
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        let view = ScrollView(.vertical) {
            RulesAndAuditView(
                store: store,
                navigation: nav,
                accessibilityMonitor: monitor,
                initialSubtab: .autoGuards
            )
            .padding(24)
        }
        .frame(width: 760, height: 640)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 760 * 2)
        XCTAssertEqual(cgImage.height, 640 * 2)
    }

    // MARK: - 7. SettingsNavigationModel Direct Route Switching & History Removal

    @MainActor
    func testSettingsNavigationDirectRouteSwitchingPreservesSubtabs() {
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .autoGuards)

        nav.selectRulesSubtab(.customRules)
        XCTAssertEqual(nav.selectedTab, .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .customRules)

        nav.focusAgentSource("claude-code")
        XCTAssertEqual(nav.selectedTab, .toolsAndRuntime)
        XCTAssertEqual(nav.dataSourcesSubtab, .agents)
        XCTAssertEqual(nav.focusedSourceId, "claude-code")

        nav.selectDataSourcesSubtab(.models)
        XCTAssertEqual(nav.dataSourcesSubtab, .models)
        XCTAssertNil(nav.focusedSourceId)
    }

    @MainActor
    func testSettingsNavigationExperienceDistillAndWorkshopRouting() {
        let nav = SettingsNavigationModel(initialTab: .islandScreen)
        nav.openExperienceDistill()
        XCTAssertEqual(nav.selectedTab, .savingsAndCleanup)
        XCTAssertEqual(nav.workshopSubtab, .rulesAndCleanup)
        XCTAssertTrue(nav.consumePendingExpandRetrospective())
        XCTAssertFalse(nav.consumePendingExpandRetrospective())

        nav.navigate(to: .savingsAndCleanup, workshopSubtab: .costAndHygiene)
        XCTAssertEqual(nav.selectedTab, .savingsAndCleanup)
        XCTAssertEqual(nav.workshopSubtab, .costAndHygiene)
    }

    @MainActor
    func testSettingsViewWithoutHistoryNavigationBarRendersOffscreenCleanly() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-history-bar-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        nav.selectRulesSubtab(.customRules)
        nav.focusAgentSource("claude-code")

        let view = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            navigation: nav
        )
        .frame(width: 1040, height: 720)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 1040 * 2)
        XCTAssertEqual(cgImage.height, 720 * 2)
    }

    // MARK: - 8. CC Switch & Hook Drift Interoperability

    func testAgentSourceStatusDecodesHookDriftedAndDefaultsFalse() throws {
        let legacyJson = """
        {
          "id": "claude-code",
          "monitoringEnabled": true,
          "detectedOnDisk": true,
          "activeSessionCount": 0,
          "hookSupported": true,
          "hookInstalled": false
        }
        """
        let legacyStatus = try JSONDecoder().decode(AgentSourceStatus.self, from: Data(legacyJson.utf8))
        XCTAssertFalse(legacyStatus.hookDrifted)

        let driftedJson = """
        {
          "id": "claude-code",
          "monitoringEnabled": true,
          "detectedOnDisk": true,
          "activeSessionCount": 0,
          "hookSupported": true,
          "hookInstalled": false,
          "hookDrifted": true
        }
        """
        let driftedStatus = try JSONDecoder().decode(AgentSourceStatus.self, from: Data(driftedJson.utf8))
        XCTAssertTrue(driftedStatus.hookDrifted)
    }

    func testSourceControlActionEncodesDismissHookDrift() throws {
        let action = SourceControlAction(sourceId: "claude-code", op: .dismissHookDrift)
        let data = try JSONEncoder().encode(action)
        let line = try XCTUnwrap(String(data: data, encoding: .utf8))
        let json = try decodeJsonObject(line)
        XCTAssertEqual(json["sourceId"] as? String, "claude-code")
        XCTAssertEqual(json["op"] as? String, "dismiss_hook_drift")
    }

    func testLlmProviderProfileViewFormatsCcSwitchSourceLabel() throws {
        let json = """
        {
          "id": "cc-switch-claude",
          "name": "CC Switch Claude",
          "source": "cc-switch",
          "sourceDetail": "~/.cc-switch/cc-switch.db",
          "apiFormat": "anthropic-messages",
          "authHeaderMode": "x-api-key",
          "baseUrl": "https://api.example.com",
          "defaultModel": "claude-sonnet-4-20250514",
          "models": [],
          "hasApiKey": true,
          "readOnly": true
        }
        """
        let profile = try JSONDecoder().decode(LlmProviderProfileView.self, from: Data(json.utf8))
        XCTAssertEqual(profile.source, "cc-switch")
        XCTAssertEqual(profile.sourceBadgeLabel, "CC Switch")
        XCTAssertTrue(profile.isAutoDiscovered)
    }

    @MainActor
    func testRulesAndAuditHostNativeForwardWithHookDriftRendersOffscreenCleanly() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-hook-drift-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        store.handle(.agentSourcesUpdate(
            agentSources: [
                AgentSourceStatus(
                    id: "claude-code",
                    monitoringEnabled: true,
                    detectedOnDisk: true,
                    activeSessionCount: 1,
                    hookSupported: true,
                    hookInstalled: false,
                    hookConfigPath: "~/.claude/settings.json",
                    hookDrifted: true
                ),
                AgentSourceStatus(
                    id: "codex",
                    monitoringEnabled: true,
                    detectedOnDisk: true,
                    activeSessionCount: 0,
                    hookSupported: true,
                    hookInstalled: true,
                    hookConfigPath: "~/.codex/hooks.json"
                ),
            ],
            lastResult: nil,
            ts: 1_759_260_600_000
        ))

        let monitor = AccessibilityTrustMonitor()
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        let view = ScrollView(.vertical) {
            RulesAndAuditView(
                store: store,
                navigation: nav,
                accessibilityMonitor: monitor,
                initialSubtab: .autoGuards
            )
            .padding(24)
        }
        .frame(width: 760, height: 640)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 760 * 2)
        XCTAssertEqual(cgImage.height, 640 * 2)
    }

    // MARK: - 9. CommandGuardPatternHelper & HookCoexistenceLevel

    func testCommandGuardPatternHelperParsesAndRecompilesReleaseDeployPreset() throws {
        let preset = try XCTUnwrap(
            BalancedGuardrailPack.rules.first { $0.id == "vigil-preset-confirm-release-deploy" }
        )
        let parsed = try XCTUnwrap(
            CommandGuardPatternHelper.parseToChips(pattern: preset.pattern, ruleId: preset.id)
        )
        XCTAssertEqual(parsed.options.count, 7)
        XCTAssertEqual(parsed.selectedIds.count, 7)

        let mcakChip = try XCTUnwrap(parsed.options.first { $0.label == "mcak release" })
        var nextSelected = parsed.selectedIds
        nextSelected.remove(mcakChip.id)
        let editedState = CommandGuardPatternHelper.ParsedChipState(
            options: parsed.options,
            selectedIds: nextSelected
        )

        let recompiled = CommandGuardPatternHelper.compilePattern(from: editedState)
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("mcak release 0.7.0.1", against: recompiled),
            .allowed
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("npm publish", against: recompiled),
            .matched
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("kubectl apply -f a.yaml", against: recompiled),
            .matched
        )

        let reparsed = try XCTUnwrap(
            CommandGuardPatternHelper.parseToChips(pattern: recompiled, ruleId: preset.id)
        )
        XCTAssertEqual(reparsed.options.count, 7)
        XCTAssertEqual(reparsed.selectedIds.count, 6)
        XCTAssertFalse(reparsed.selectedIds.contains(mcakChip.id))
    }

    func testCommandGuardPatternHelperParsesAndRecompilesDestructiveGitPreset() throws {
        let preset = try XCTUnwrap(
            BalancedGuardrailPack.legacyRules.first { $0.id == "vigil-preset-confirm-destructive-git" }
        )
        let parsed = try XCTUnwrap(
            CommandGuardPatternHelper.parseToChips(pattern: preset.pattern, ruleId: preset.id)
        )
        XCTAssertEqual(parsed.options.count, 3)
        XCTAssertEqual(parsed.selectedIds.count, 3)

        let cleanChip = try XCTUnwrap(parsed.options.first { $0.label == "git clean -f" })
        var nextSelected = parsed.selectedIds
        nextSelected.remove(cleanChip.id)
        let editedState = CommandGuardPatternHelper.ParsedChipState(
            options: parsed.options,
            selectedIds: nextSelected
        )

        let recompiled = CommandGuardPatternHelper.compilePattern(from: editedState)
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("git checkout -- .", against: recompiled),
            .matched
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("git reset --hard", against: recompiled),
            .matched
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("git clean -fd", against: recompiled),
            .allowed
        )
    }

    func testCommandGuardPatternHelperReturnsNilForComplexLookaheadRegex() throws {
        let preset = try XCTUnwrap(
            BalancedGuardrailPack.rules.first { $0.id == "vigil-preset-confirm-merge-to-master" }
        )
        XCTAssertNil(CommandGuardPatternHelper.parseToChips(pattern: preset.pattern, ruleId: preset.id))
        XCTAssertNil(CommandGuardPatternHelper.humanSummary(for: preset.pattern, ruleId: preset.id))
    }

    func testCommandGuardPatternHelperCustomPhrasesAndHumanSummary() {
        let frag1 = CommandGuardPatternHelper.compileFragment(forPlainPhrase: "  mcak   release ")
        XCTAssertEqual(frag1, #"mcak\s+release"#)

        let shortOptions = [
            CommandGuardPatternHelper.CommandChipOption(
                id: "custom:1",
                label: "mcak release",
                regexFragment: frag1,
                isPreset: false
            ),
            CommandGuardPatternHelper.CommandChipOption(
                id: "custom:2",
                label: "vercel --prod",
                regexFragment: CommandGuardPatternHelper.compileFragment(forPlainPhrase: "vercel --prod"),
                isPreset: false
            ),
        ]
        let shortCompiled = CommandGuardPatternHelper.compilePattern(
            from: .init(options: shortOptions, selectedIds: ["custom:1", "custom:2"])
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.humanSummary(for: shortCompiled),
            "命中：mcak release · vercel --prod"
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("mcak release 0.7.0.1", against: shortCompiled),
            .matched
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("   ", against: shortCompiled),
            .empty
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.testCommand("npm test", against: "[unclosed"),
            .invalidRegex
        )

        let longPhrases = ["cmd one", "cmd two", "cmd three", "cmd four"]
        let longOptions = longPhrases.enumerated().map { idx, phrase in
            CommandGuardPatternHelper.CommandChipOption(
                id: "c:\(idx)",
                label: phrase,
                regexFragment: CommandGuardPatternHelper.compileFragment(forPlainPhrase: phrase),
                isPreset: false
            )
        }
        let longCompiled = CommandGuardPatternHelper.compilePattern(
            from: .init(options: longOptions, selectedIds: Set(longOptions.map(\.id)))
        )
        XCTAssertEqual(
            CommandGuardPatternHelper.humanSummary(for: longCompiled),
            "命中：cmd one · cmd two · cmd three 等 4 项"
        )
    }

    func testHookHealthDisplayHelperCoexistenceLevelsAndDescriptions() {
        let serialIssue = ThirdPartyHookIssue(
            kind: "coexisting_hook",
            name: "context-helper",
            events: ["PreToolUse"],
            message: "并存 Hook",
            configPath: "~/.claude/settings.json",
            entries: [
                ThirdPartyHookMatchEntry(
                    eventName: "PreToolUse",
                    jsonPath: "hooks.PreToolUse[0].hooks[0]",
                    matcher: "Grep|Glob|Bash",
                    command: "/usr/local/bin/context-helper",
                    line: 10,
                    snippet: "{\"command\": \"/usr/local/bin/context-helper\"}"
                )
            ]
        )
        let serialLevel = HookHealthDisplayHelper.coexistenceLevel(for: serialIssue)
        XCTAssertEqual(serialLevel, .serialInfo)
        XCTAssertEqual(HookHealthDisplayHelper.coexistingPillTitle(for: serialLevel), "正常并存")
        let serialDesc = HookHealthDisplayHelper.coexistingDescription(for: serialIssue)
        XCTAssertTrue(serialDesc.contains("PreToolUse"))
        XCTAssertTrue(serialDesc.contains("Grep、Glob、Bash"))
        XCTAssertTrue(serialDesc.contains("并非报错"))

        let approvalIssue = ThirdPartyHookIssue(
            kind: "coexisting_hook",
            name: "other-approver",
            events: ["PermissionRequest"],
            message: "可能重复弹窗",
            configPath: "~/.claude/settings.json",
            entries: [
                ThirdPartyHookMatchEntry(
                    eventName: "PermissionRequest",
                    jsonPath: "hooks.PermissionRequest[0].hooks[0]",
                    command: "/usr/local/bin/other-approver",
                    line: 20,
                    snippet: "{\"command\": \"/usr/local/bin/other-approver\"}"
                )
            ]
        )
        let approvalLevel = HookHealthDisplayHelper.coexistenceLevel(for: approvalIssue)
        XCTAssertEqual(approvalLevel, .approvalOverlap)
        XCTAssertEqual(HookHealthDisplayHelper.coexistingPillTitle(for: approvalLevel), "可能重复弹窗")
        let approvalDesc = HookHealthDisplayHelper.coexistingDescription(for: approvalIssue)
        XCTAssertTrue(approvalDesc.contains("重复审批弹窗"))

        let brokenIssue = ThirdPartyHookIssue(
            kind: "broken_binary",
            name: "dead-hook",
            missingPath: "/opt/missing/hook",
            events: ["PreToolUse"],
            message: "失效"
        )
        let brokenLevel = HookHealthDisplayHelper.coexistenceLevel(for: brokenIssue)
        XCTAssertEqual(brokenLevel, .broken)
        XCTAssertEqual(HookHealthDisplayHelper.coexistingPillTitle(for: brokenLevel), "程序已失效")
    }

    // MARK: - 10. Antigravity Island Question Reply Toggle

    @MainActor
    func testAgyIslandQuestionReplyEnabledDefaultPersistenceAndIpcEncoding() throws {
        let defaults = makeIsolatedDefaults()
        let guardConfigURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-agy-reply-guard-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: guardConfigURL) }

        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase4-agy-reply-\(UUID().uuidString).sock")
        let recorder = JsonLineRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults,
            guardConfigURL: guardConfigURL
        )
        defer { store.setConnectedRunningForTesting(false) }

        XCTAssertTrue(store.agyIslandQuestionReplyEnabled)
        XCTAssertNil(defaults.object(forKey: VigilPreferenceKeys.agyIslandQuestionReplyEnabled))

        store.setConnectedRunningForTesting(true)
        store.setAgyIslandQuestionReplyEnabled(false)

        XCTAssertFalse(store.agyIslandQuestionReplyEnabled)
        XCTAssertEqual(
            defaults.object(forKey: VigilPreferenceKeys.agyIslandQuestionReplyEnabled) as? Bool,
            false
        )

        let offPayload = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(offPayload["type"] as? String, "runtime_guardrail_config")
        XCTAssertEqual(offPayload["agyIslandQuestionReplyEnabled"] as? Bool, false)

        let guardData = try Data(contentsOf: guardConfigURL)
        let guardJson = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: guardData) as? [String: Any]
        )
        XCTAssertEqual(guardJson["agyIslandQuestionReplyEnabled"] as? Bool, false)

        let reloaded = PulseStore(
            socketPath: client.socketPath,
            client: PulseSocketClient(socketPath: client.socketPath),
            userDefaults: defaults
        )
        XCTAssertFalse(reloaded.agyIslandQuestionReplyEnabled)

        store.resetPreferencesToDefaults()
        XCTAssertTrue(store.agyIslandQuestionReplyEnabled)
        XCTAssertEqual(
            defaults.object(forKey: VigilPreferenceKeys.agyIslandQuestionReplyEnabled) as? Bool,
            true
        )

        let resetPayload = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(resetPayload["type"] as? String, "runtime_guardrail_config")
        XCTAssertEqual(resetPayload["agyIslandQuestionReplyEnabled"] as? Bool, true)
    }

    @MainActor
    func testRulesAndAuditHostNativeForwardAgyQuestionReplyToggleRendersOffscreenCleanly() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-agy-toggle-render-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        store.setAgyIslandQuestionReplyEnabled(false)

        let monitor = AccessibilityTrustMonitor()
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        let view = ScrollView(.vertical) {
            RulesAndAuditView(
                store: store,
                navigation: nav,
                accessibilityMonitor: monitor,
                initialSubtab: .autoGuards
            )
            .padding(24)
        }
        .frame(width: 760, height: 640)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 760 * 2)
        XCTAssertEqual(cgImage.height, 640 * 2)
    }

    // MARK: - 10. AdapterHealth & Antigravity AX Probe Degradation + Conservative Toggle

    func testAntigravityAXHealthTrackerPermissionDeniedAndInvalidUIElement() {
        var tracker = AntigravityAXHealthTracker()

        // 1) 按钮点击期间的自然退场错误 `.invalidUIElement` 不计入 AX 降级
        XCTAssertTrue(AntigravityAXApprovalBridge.isPressLikelyUnmounted(.invalidUIElement))
        let afterTransient = tracker.recordScan(
            windowsError: .invalidUIElement,
            isAccessibilityTrusted: true,
            hasRunningAntigravityApp: true,
            hasActiveAntigravitySession: true,
            windowCount: 0,
            mountedConversationCount: 0,
            matchedCardCount: 0,
            nowMs: 1_000
        )
        XCTAssertNil(afterTransient)
        XCTAssertEqual(tracker.consecutiveEmptyActiveScans, 0)

        // 2) `.apiDisabled` 立即触发 permissionDenied / AX_PERMISSION_DENIED
        let denied = tracker.recordScan(
            windowsError: .apiDisabled,
            isAccessibilityTrusted: false,
            hasRunningAntigravityApp: true,
            hasActiveAntigravitySession: true,
            windowCount: 0,
            mountedConversationCount: 0,
            matchedCardCount: 0,
            nowMs: 2_000
        )
        XCTAssertEqual(denied?.state, .permissionDenied)
        XCTAssertEqual(denied?.code, "AX_PERMISSION_DENIED")
        XCTAssertTrue(denied?.isDegraded == true)
        XCTAssertEqual(denied?.consecutiveFailures, 1)
        XCTAssertEqual(denied?.degradedSince, 2_000)

        // 3) 恢复扫到有效 `/c/` 对话或卡片后立即重置为 healthy
        let recovered = tracker.recordScan(
            windowsError: .success,
            isAccessibilityTrusted: true,
            hasRunningAntigravityApp: true,
            hasActiveAntigravitySession: true,
            windowCount: 1,
            mountedConversationCount: 1,
            matchedCardCount: 0,
            nowMs: 5_000
        )
        XCTAssertEqual(recovered?.state, .healthy)
        XCTAssertFalse(recovered?.isDegraded ?? true)
        XCTAssertEqual(recovered?.consecutiveFailures, 0)
        XCTAssertEqual(recovered?.lastHealthyAt, 5_000)
        XCTAssertNil(recovered?.degradedSince)
    }

    func testAntigravityAXHealthTrackerDegradesAfter10EmptyActiveScansAndRecovers() {
        var tracker = AntigravityAXHealthTracker()

        // 前 9 次活跃扫描未扫到窗口/卡片，仍保持健康不误报
        for idx in 1...9 {
            let status = tracker.recordScan(
                windowsError: .success,
                isAccessibilityTrusted: true,
                hasRunningAntigravityApp: true,
                hasActiveAntigravitySession: true,
                windowCount: 1,
                mountedConversationCount: 0,
                matchedCardCount: 0,
                nowMs: Double(idx * 1_000)
            )
            XCTAssertEqual(status?.state, .healthy)
            XCTAssertFalse(status?.isDegraded ?? true)
            XCTAssertEqual(tracker.consecutiveEmptyActiveScans, idx)
        }

        // 第 10 次连续空载扫描触发 AX_DOM_MISMATCH 降级
        let degraded = tracker.recordScan(
            windowsError: .success,
            isAccessibilityTrusted: true,
            hasRunningAntigravityApp: true,
            hasActiveAntigravitySession: true,
            windowCount: 1,
            mountedConversationCount: 0,
            matchedCardCount: 0,
            nowMs: 10_000
        )
        XCTAssertEqual(degraded?.state, .degraded)
        XCTAssertEqual(degraded?.code, "AX_DOM_MISMATCH")
        XCTAssertTrue(degraded?.isDegraded == true)
        XCTAssertEqual(degraded?.consecutiveFailures, 10)
        XCTAssertEqual(degraded?.degradedSince, 10_000)

        // 恢复扫到有效 `/c/` 节点后立即清零恢复
        let recovered = tracker.recordScan(
            windowsError: .success,
            isAccessibilityTrusted: true,
            hasRunningAntigravityApp: true,
            hasActiveAntigravitySession: true,
            windowCount: 1,
            mountedConversationCount: 1,
            matchedCardCount: 0,
            nowMs: 12_000
        )
        XCTAssertEqual(recovered?.state, .healthy)
        XCTAssertFalse(recovered?.isDegraded ?? true)
        XCTAssertEqual(tracker.consecutiveEmptyActiveScans, 0)
    }

    @MainActor
    func testPulseStoreEffectiveAdapterHealthMerging() {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-health-merge-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )

        let claudeSchemaMismatch = AdapterHealthStatus(
            state: .schemaMismatch,
            code: "LOG_SCHEMA_CHANGED",
            message: "日志格式变化",
            consecutiveFailures: 2
        )
        let claudeSource = AgentSourceStatus(
            id: "claude-code",
            monitoringEnabled: true,
            detectedOnDisk: true,
            activeSessionCount: 1,
            hookSupported: true,
            hookInstalled: true,
            adapterHealth: claudeSchemaMismatch
        )
        XCTAssertEqual(store.effectiveAdapterHealth(for: claudeSource), claudeSchemaMismatch)

        let agyHealthy = AgentSourceStatus(
            id: "antigravity",
            monitoringEnabled: true,
            detectedOnDisk: true,
            activeSessionCount: 1,
            hookSupported: true,
            hookInstalled: true,
            adapterHealth: AdapterHealthStatus(state: .healthy, consecutiveFailures: 0)
        )
        let axDegraded = AdapterHealthStatus(
            state: .degraded,
            code: "AX_DOM_MISMATCH",
            message: "连续 10 次未扫到卡片",
            consecutiveFailures: 10
        )
        store.updateAntigravityAXHealth(axDegraded)
        XCTAssertEqual(store.effectiveAdapterHealth(for: agyHealthy), axDegraded)

        // 若后端已报 schema_mismatch 且 AX 为普通降级，保留后端结构异常；但 AX 权限拒绝优先曝光
        let agySchemaMismatch = AgentSourceStatus(
            id: "antigravity",
            monitoringEnabled: true,
            detectedOnDisk: true,
            activeSessionCount: 1,
            hookSupported: true,
            hookInstalled: true,
            adapterHealth: claudeSchemaMismatch
        )
        XCTAssertEqual(store.effectiveAdapterHealth(for: agySchemaMismatch), claudeSchemaMismatch)

        let axDenied = AdapterHealthStatus(
            state: .permissionDenied,
            code: "AX_PERMISSION_DENIED",
            message: "辅助功能权限未生效",
            consecutiveFailures: 1
        )
        store.updateAntigravityAXHealth(axDenied)
        XCTAssertEqual(store.effectiveAdapterHealth(for: agySchemaMismatch), axDenied)
    }

    @MainActor
    func testDataSourcesDegradedHealthAndBackgroundTabSwitchToggleRenderCleanly() throws {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-health-ui-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        XCTAssertFalse(store.allowBackgroundTabSwitchApproval)
        store.setAllowBackgroundTabSwitchApproval(true)
        XCTAssertTrue(store.allowBackgroundTabSwitchApproval)
        XCTAssertEqual(
            defaults.object(forKey: VigilPreferenceKeys.allowBackgroundTabSwitchApproval) as? Bool,
            true
        )

        store.applyAgentSourcesUpdate([
            AgentSourceStatus(
                id: "claude-code",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 1,
                hookSupported: true,
                hookInstalled: true,
                adapterHealth: AdapterHealthStatus(
                    state: .schemaMismatch,
                    code: "LOG_SCHEMA_CHANGED",
                    message: "日志字段发生变化，部分指标降级",
                    consecutiveFailures: 3
                )
            ),
            AgentSourceStatus(
                id: "antigravity",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 1,
                hookSupported: true,
                hookInstalled: true
            ),
        ])
        store.updateAntigravityAXHealth(
            AdapterHealthStatus(
                state: .permissionDenied,
                code: "AX_PERMISSION_DENIED",
                message: "辅助功能权限未生效，灵动岛无法读取 Antigravity 窗口审批卡片，请重新授权",
                consecutiveFailures: 1
            )
        )

        let dataSourcesView = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            navigation: SettingsNavigationModel(initialTab: .toolsAndRuntime)
        )
        .frame(width: 1040, height: 760)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let dsRenderer = ImageRenderer(content: dataSourcesView)
        dsRenderer.scale = 2.0
        let dsImage = try XCTUnwrap(dsRenderer.cgImage)
        XCTAssertEqual(dsImage.width, 1040 * 2)
        XCTAssertEqual(dsImage.height, 760 * 2)

        let rulesView = ScrollView(.vertical) {
            RulesAndAuditView(
                store: store,
                navigation: SettingsNavigationModel(initialTab: .rulesAndAudit),
                accessibilityMonitor: AccessibilityTrustMonitor(),
                initialSubtab: .autoGuards
            )
            .padding(24)
        }
        .frame(width: 760, height: 720)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let rulesRenderer = ImageRenderer(content: rulesView)
        rulesRenderer.scale = 2.0
        let rulesImage = try XCTUnwrap(rulesRenderer.cgImage)
        XCTAssertEqual(rulesImage.width, 760 * 2)
        XCTAssertEqual(rulesImage.height, 720 * 2)

        store.resetPreferencesToDefaults()
        XCTAssertFalse(store.allowBackgroundTabSwitchApproval)
    }

    func testBalancedGuardrailPackAutoGuardCoverageHelper() {
        XCTAssertTrue(
            BalancedGuardrailPack.isCoveredByAutoGuard(
                "vigil-preset-deny-force-push",
                dangerousCommandGuardEnabled: true
            )
        )
        XCTAssertTrue(
            BalancedGuardrailPack.isCoveredByAutoGuard(
                "vigil-preset-confirm-destructive-git",
                dangerousCommandGuardEnabled: true
            )
        )
        XCTAssertFalse(
            BalancedGuardrailPack.isCoveredByAutoGuard(
                "vigil-preset-deny-force-push",
                dangerousCommandGuardEnabled: false
            )
        )
        XCTAssertFalse(
            BalancedGuardrailPack.isCoveredByAutoGuard(
                "vigil-preset-confirm-merge-to-master",
                dangerousCommandGuardEnabled: true
            )
        )
        XCTAssertFalse(
            BalancedGuardrailPack.isCoveredByAutoGuard(
                "vigil-preset-confirm-git-push",
                dangerousCommandGuardEnabled: true
            )
        )
        XCTAssertFalse(
            BalancedGuardrailPack.isCoveredByAutoGuard(
                "vigil-preset-confirm-release-deploy",
                dangerousCommandGuardEnabled: true
            )
        )
    }

    func testAutoGuardEvidenceResolutionCoversHitGuardingAndPausedStates() {
        XCTAssertEqual(
            RulesAndAuditView.resolveAutoGuardEvidence(
                isEnabled: true,
                interceptCount: 4,
                auditDays: 7,
                zeroHitText: "守护中 · 近 7 天无挂死"
            ),
            RulesAndAuditView.AutoGuardEvidence(text: "近 7 天已拦截 4 次", tone: .activeHit)
        )
        XCTAssertEqual(
            RulesAndAuditView.resolveAutoGuardEvidence(
                isEnabled: true,
                interceptCount: 0,
                auditDays: 7,
                zeroHitText: "守护中 · 近 7 天无挂死"
            ),
            RulesAndAuditView.AutoGuardEvidence(text: "守护中 · 近 7 天无挂死", tone: .guarding)
        )
        XCTAssertEqual(
            RulesAndAuditView.resolveAutoGuardEvidence(
                isEnabled: false,
                interceptCount: 9,
                auditDays: 7,
                zeroHitText: "守护中 · 近 7 天无挂死"
            ),
            RulesAndAuditView.AutoGuardEvidence(text: "已暂停", tone: .paused)
        )
    }

    @MainActor
    func testRulesAndAuditCustomRulesWithAutoGuardCoverageBadgeRendersOffscreen() throws {
        let suiteName = "Phase4RulesCustomCoverage.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/nonexistent-custom-rules-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        store.setDangerousCommandGuardEnabled(true)

        let customView = ScrollView(.vertical) {
            RulesAndAuditView(
                store: store,
                navigation: SettingsNavigationModel(initialTab: .rulesAndAudit),
                accessibilityMonitor: AccessibilityTrustMonitor(),
                initialSubtab: .customRules
            )
            .padding(24)
        }
        .frame(width: 760, height: 720)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: customView)
        renderer.scale = 2.0
        let image = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(image.width, 760 * 2)
        XCTAssertEqual(image.height, 720 * 2)
    }

    // MARK: - Audit Ledger Pagination & Lazy Action Kind

    private func makeDummyAuditRecords(count: Int) -> [ApprovalAuditRecord] {
        (0..<count).map { index in
            ApprovalAuditRecord(
                id: "rec-\(index)",
                ts: Double(1_759_260_000_000 + index * 1000),
                agentType: "claude-code",
                projectName: "agentBuild",
                cwd: "/Users/dev/agentBuild",
                toolName: "Bash",
                command: "echo \(index)",
                headline: "命令 \(index)",
                riskLevel: .low,
                outcome: .allow
            )
        }
    }

    @MainActor
    func testAuditPageSliceEmptySingleMultiAndClamped() {
        let emptyPage = RulesAndAuditView.auditPageSlice(records: [], pageIndex: 0)
        XCTAssertTrue(emptyPage.items.isEmpty)
        XCTAssertEqual(emptyPage.clampedPage, 0)
        XCTAssertEqual(emptyPage.totalPages, 0)
        XCTAssertEqual(emptyPage.rangeStart, 0)
        XCTAssertEqual(emptyPage.rangeEnd, 0)

        let tenRecords = makeDummyAuditRecords(count: 10)
        let singlePage = RulesAndAuditView.auditPageSlice(records: tenRecords, pageIndex: 0)
        XCTAssertEqual(singlePage.items.count, 10)
        XCTAssertEqual(singlePage.clampedPage, 0)
        XCTAssertEqual(singlePage.totalPages, 1)
        XCTAssertEqual(singlePage.rangeStart, 1)
        XCTAssertEqual(singlePage.rangeEnd, 10)

        let singlePageOutOfBounds = RulesAndAuditView.auditPageSlice(records: tenRecords, pageIndex: 5)
        XCTAssertEqual(singlePageOutOfBounds.clampedPage, 0)
        XCTAssertEqual(singlePageOutOfBounds.rangeStart, 1)
        XCTAssertEqual(singlePageOutOfBounds.rangeEnd, 10)

        let hundredRecords = makeDummyAuditRecords(count: 100)
        let page0 = RulesAndAuditView.auditPageSlice(records: hundredRecords, pageIndex: 0)
        XCTAssertEqual(page0.items.count, 15)
        XCTAssertEqual(page0.items.first?.id, "rec-0")
        XCTAssertEqual(page0.items.last?.id, "rec-14")
        XCTAssertEqual(page0.clampedPage, 0)
        XCTAssertEqual(page0.totalPages, 7)
        XCTAssertEqual(page0.rangeStart, 1)
        XCTAssertEqual(page0.rangeEnd, 15)

        let page1 = RulesAndAuditView.auditPageSlice(records: hundredRecords, pageIndex: 1)
        XCTAssertEqual(page1.items.count, 15)
        XCTAssertEqual(page1.items.first?.id, "rec-15")
        XCTAssertEqual(page1.items.last?.id, "rec-29")
        XCTAssertEqual(page1.clampedPage, 1)
        XCTAssertEqual(page1.totalPages, 7)
        XCTAssertEqual(page1.rangeStart, 16)
        XCTAssertEqual(page1.rangeEnd, 30)

        let lastPage = RulesAndAuditView.auditPageSlice(records: hundredRecords, pageIndex: 6)
        XCTAssertEqual(lastPage.items.count, 10)
        XCTAssertEqual(lastPage.items.first?.id, "rec-90")
        XCTAssertEqual(lastPage.items.last?.id, "rec-99")
        XCTAssertEqual(lastPage.clampedPage, 6)
        XCTAssertEqual(lastPage.totalPages, 7)
        XCTAssertEqual(lastPage.rangeStart, 91)
        XCTAssertEqual(lastPage.rangeEnd, 100)

        let clampedHigh = RulesAndAuditView.auditPageSlice(records: hundredRecords, pageIndex: 99)
        XCTAssertEqual(clampedHigh.clampedPage, 6)
        XCTAssertEqual(clampedHigh.rangeStart, 91)
        XCTAssertEqual(clampedHigh.rangeEnd, 100)

        let clampedLow = RulesAndAuditView.auditPageSlice(records: hundredRecords, pageIndex: -3)
        XCTAssertEqual(clampedLow.clampedPage, 0)
        XCTAssertEqual(clampedLow.rangeStart, 1)
        XCTAssertEqual(clampedLow.rangeEnd, 15)
    }

    @MainActor
    func testAuditRecordRowActionKindMatchesAuditRecordRowAction() {
        let cases: [ApprovalAuditRecord] = [
            ApprovalAuditRecord(
                id: "kind-efficiency",
                ts: 100,
                agentType: "claude-code",
                projectName: "agentBuild",
                cwd: "/Users/dev/agentBuild",
                toolName: "Read",
                command: "README.md",
                headline: "重复读文件已拦截",
                riskLevel: .low,
                outcome: .policyBlock,
                ruleId: "efficiency_read_dedup"
            ),
            ApprovalAuditRecord(
                id: "kind-vigil-policy",
                ts: 200,
                agentType: "claude-code",
                projectName: "agentBuild",
                cwd: "/Users/dev/agentBuild",
                toolName: "Bash",
                command: "git push --force",
                headline: "禁止强推远端分支",
                riskLevel: .high,
                outcome: .policyBlock,
                ruleId: "rule-force-push"
            ),
            ApprovalAuditRecord(
                id: "kind-vigil-label",
                ts: 250,
                agentType: "pi",
                projectName: "honour",
                cwd: "/Users/dev/honour",
                toolName: "bash",
                command: "git checkout -b feat/foo",
                headline: "执行 Git 仓库变更操作",
                riskLevel: .medium,
                outcome: .allow,
                policyRuleLabel: "sf-guard-4e96c9e3fd2d"
            ),
            ApprovalAuditRecord(
                id: "kind-native-command",
                ts: 300,
                agentType: "claude-code",
                projectName: "agentBuild",
                cwd: "/Users/dev/agentBuild",
                toolName: "Bash",
                command: "git push --force origin main",
                headline: "用户拒绝强制推送",
                riskLevel: .high,
                outcome: .deny
            ),
            ApprovalAuditRecord(
                id: "kind-native-headline-only",
                ts: 350,
                agentType: "codex",
                projectName: "agentBuild",
                cwd: "/Users/dev/agentBuild",
                toolName: "Bash",
                command: nil,
                headline: "运行 `npm test`",
                riskLevel: .low,
                outcome: .allow
            ),
            ApprovalAuditRecord(
                id: "kind-native-non-generic-tool",
                ts: 380,
                agentType: "codex",
                projectName: "agentBuild",
                cwd: "/Users/dev/agentBuild",
                toolName: "write_file",
                command: nil,
                headline: "",
                riskLevel: .medium,
                outcome: .deny
            ),
            ApprovalAuditRecord(
                id: "kind-empty-generic-shell",
                ts: 400,
                agentType: "codex",
                projectName: "agentBuild",
                cwd: "/Users/dev/agentBuild",
                toolName: "bash",
                command: nil,
                headline: "",
                riskLevel: .low,
                outcome: .deny
            ),
            ApprovalAuditRecord(
                id: "kind-empty",
                ts: 500,
                agentType: "codex",
                projectName: "agentBuild",
                cwd: "/Users/dev/agentBuild",
                toolName: "",
                command: nil,
                headline: "",
                riskLevel: .low,
                outcome: .deny
            ),
        ]

        for record in cases {
            let kind = RulesAndAuditView.auditRecordRowActionKind(for: record)
            let expectedKind: RulesAndAuditView.AuditRecordRowActionKind?
            switch RulesAndAuditView.auditRecordRowAction(for: record) {
            case .viewRules:
                expectedKind = .viewRules
            case .convertToRule:
                expectedKind = .convertToRule
            case nil:
                expectedKind = nil
            }
            XCTAssertEqual(kind, expectedKind, "Mismatch for record \(record.id)")
        }
    }
}
