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
                .assets,
                .automation,
                .dataSources,
                .costAudit,
            ]
        )
        XCTAssertTrue(SettingsTab.primaryTabs.contains(.rulesAndAudit))
        XCTAssertTrue(SettingsTab.primaryTabs.contains(.assets))
        XCTAssertEqual(SettingsTab.rulesAndAudit.title, "安全拦截")
        XCTAssertEqual(SettingsTab.automation.title, "自动化与通知")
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
        XCTAssertEqual(rules.count, 5)
        XCTAssertEqual(rules[1].id, "vigil-preset-confirm-merge-to-master")
        XCTAssertEqual(Set(rules.map(\.id)).count, rules.count)
        for rule in rules {
            let validation = CommandGuardRegexValidator.validate(rule.pattern)
            XCTAssertTrue(validation.isValid, "Invalid preset regex for \(rule.id): \(validation.errorMessage ?? "")")
        }
    }

    func testBalancedGuardrailPackMissingRulesAndIsFullyInstalled() {
        XCTAssertEqual(BalancedGuardrailPack.missingRules(from: []).count, 5)
        XCTAssertFalse(BalancedGuardrailPack.isFullyInstalled(in: []))

        let byIdRule = PersistedCommandGuardSummary(
            id: BalancedGuardrailPack.rules[0].id,
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: "custom-different-pattern",
            action: "deny",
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
            BalancedGuardrailPack.rules[3].id,
            BalancedGuardrailPack.rules[4].id,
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
                initialSubtab: .hostNativeForward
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

    // MARK: - 7. SettingsNavigationModel Back / Forward History

    @MainActor
    func testSettingsNavigationBackAndForwardPreservesRulesSubtab() {
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        XCTAssertFalse(nav.canGoBack)
        XCTAssertFalse(nav.canGoForward)

        nav.selectRulesSubtab(.hostNativeForward)
        XCTAssertTrue(nav.canGoBack)
        XCTAssertEqual(nav.previousRouteLabel, "安全拦截 · 命令与代码拦截")

        nav.focusAgentSource("claude-code")
        XCTAssertEqual(nav.selectedTab, .dataSources)
        XCTAssertEqual(nav.dataSourcesSubtab, .agents)
        XCTAssertEqual(nav.focusedSourceId, "claude-code")
        XCTAssertEqual(nav.previousRouteLabel, "安全拦截 · 窗口弹窗与 Hook")

        nav.goBack()
        XCTAssertEqual(nav.selectedTab, .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .hostNativeForward)
        XCTAssertNil(nav.focusedSourceId)
        XCTAssertTrue(nav.canGoForward)
        XCTAssertEqual(nav.nextRouteLabel, "AI 工具与模型 · AI 工具接入")

        nav.goForward()
        XCTAssertEqual(nav.selectedTab, .dataSources)
        XCTAssertEqual(nav.dataSourcesSubtab, .agents)
        XCTAssertNil(nav.focusedSourceId)
        XCTAssertFalse(nav.canGoForward)
    }

    @MainActor
    func testSettingsNavigationNewRouteClearsForwardStack() {
        let nav = SettingsNavigationModel(initialTab: .islandScreen)
        nav.navigate(to: .rulesAndAudit)
        nav.navigate(to: .costAudit)

        nav.goBack()
        XCTAssertTrue(nav.canGoForward)
        XCTAssertEqual(nav.nextRouteLabel, "省时防浪费")

        nav.navigate(to: .automation)
        XCTAssertFalse(nav.canGoForward)
        XCTAssertNil(nav.nextRouteLabel)
        XCTAssertEqual(nav.previousRouteLabel, "安全拦截 · 命令与代码拦截")
    }

    @MainActor
    func testSettingsNavigationSkipsDuplicateRouteEntries() {
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        nav.navigate(to: .rulesAndAudit)
        nav.selectRulesSubtab(.vigilPreGate)
        XCTAssertFalse(nav.canGoBack)
        XCTAssertEqual(nav.backStack.count, 0)

        nav.selectRulesSubtab(.auditLedger)
        XCTAssertEqual(nav.backStack.count, 1)

        nav.selectRulesSubtab(.auditLedger)
        XCTAssertEqual(nav.backStack.count, 1)
    }

    @MainActor
    func testSettingsNavigationCapsHistoryAtMaxDepth() {
        let nav = SettingsNavigationModel(initialTab: .islandScreen)
        let tabs: [SettingsTab] = [.rulesAndAudit, .assets, .automation, .dataSources, .costAudit, .about, .islandScreen]
        for index in 0..<60 {
            nav.navigate(to: tabs[index % tabs.count])
        }
        XCTAssertEqual(nav.backStack.count, 40)

        for _ in 0..<50 {
            nav.goBack()
        }
        XCTAssertFalse(nav.canGoBack)
        XCTAssertEqual(nav.forwardStack.count, 40)
    }

    @MainActor
    func testSettingsViewWithHistoryNavigationBarRendersOffscreenCleanly() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-phase4-history-bar-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        nav.selectRulesSubtab(.hostNativeForward)
        nav.focusAgentSource("claude-code")
        XCTAssertTrue(nav.canGoBack)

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
                initialSubtab: .hostNativeForward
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
            BalancedGuardrailPack.rules.first { $0.id == "vigil-preset-confirm-destructive-git" }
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
                initialSubtab: .hostNativeForward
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
}
