import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class SettingsActionabilityTests: XCTestCase {

    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "SettingsActionabilityTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/nonexistent-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func assertRegexMatches(_ pattern: String, against sample: String, file: StaticString = #filePath, line: UInt = #line) {
        do {
            let regex = try NSRegularExpression(pattern: pattern)
            let range = NSRange(sample.startIndex..<sample.endIndex, in: sample)
            XCTAssertNotNil(
                regex.firstMatch(in: sample, range: range),
                "Expected regex /\(pattern)/ to match '\(sample)'",
                file: file,
                line: line
            )
        } catch {
            XCTFail("Invalid regex /\(pattern)/: \(error)", file: file, line: line)
        }
    }

    // MARK: - 1. Audit Record -> PolicyRulePrefillDraft

    func testFromAuditRecordExtractsGitForcePushAndDefaultsToDenyForHighRiskDeny() throws {
        let record = ApprovalAuditRecord(
            id: "audit-1",
            ts: 1_759_261_000_000,
            agentType: "claude-code",
            projectName: "agentBuild",
            cwd: "/Users/dev/work/agentBuild",
            toolName: "Bash",
            command: "git push --force origin main",
            headline: "强制推送远端分支",
            riskLevel: .high,
            outcome: .deny
        )

        let draft = try XCTUnwrap(PolicyRulePrefillBuilder.fromAuditRecord(record))
        assertRegexMatches(draft.pattern, against: "git push --force origin main")
        assertRegexMatches(draft.pattern, against: "git push --force upstream feat")
        XCTAssertFalse(draft.pattern.contains("origin"))
        XCTAssertFalse(draft.pattern.contains("main"))
        XCTAssertEqual(draft.action, "deny")
        XCTAssertEqual(draft.scope, .global)
        XCTAssertEqual(draft.workspaceCwd, "/Users/dev/work/agentBuild")
        XCTAssertFalse(draft.reason.isEmpty)
        XCTAssertEqual(draft.sampleCommand, "git push --force origin main")
    }

    func testFromAuditRecordExtractsRmRfWithoutHardcodingTempPath() throws {
        let command = "rm -rf /tmp/build_temp_998811/dist"
        let record = ApprovalAuditRecord(
            id: "audit-2",
            ts: 1_759_261_100_000,
            agentType: "codex",
            projectName: "demo",
            cwd: "/Users/dev/demo",
            toolName: "bash",
            command: command,
            headline: "递归强制删除目录",
            riskLevel: .high,
            outcome: .policyBlock
        )

        let draft = try XCTUnwrap(PolicyRulePrefillBuilder.fromAuditRecord(record))
        assertRegexMatches(draft.pattern, against: command)
        assertRegexMatches(draft.pattern, against: "rm -fr ./out")
        XCTAssertFalse(draft.pattern.contains("/tmp/"))
        XCTAssertFalse(draft.pattern.contains("build_temp_998811"))
        XCTAssertEqual(draft.action, "deny")
    }

    func testFromAuditRecordSkipsCdPrefixAndVersionNoiseForNormalCommand() throws {
        let command = "cd /Users/alice/work/app && /opt/homebrew/bin/mcak release 0.7.0.1"
        let record = ApprovalAuditRecord(
            id: "audit-3",
            ts: 1_759_261_200_000,
            agentType: "pi",
            projectName: "app",
            cwd: "/Users/alice/work/app",
            toolName: "run_command",
            command: command,
            headline: "触发发版流程",
            riskLevel: .medium,
            outcome: .allow
        )

        let draft = try XCTUnwrap(PolicyRulePrefillBuilder.fromAuditRecord(record))
        assertRegexMatches(draft.pattern, against: command)
        assertRegexMatches(draft.pattern, against: "mcak release 1.0.0")
        XCTAssertFalse(draft.pattern.contains("/Users/alice"))
        XCTAssertFalse(draft.pattern.contains("0.7.0.1"))
        XCTAssertEqual(draft.action, "confirm")
    }

    func testFromAuditRecordIgnoresTempFolderScriptHashInFavorOfToolAndFlag() throws {
        let command = "python3 /var/folders/xx/abc12345/T/run_8f9a0b1c.py --prod"
        let record = ApprovalAuditRecord(
            id: "audit-4",
            ts: 1_759_261_300_000,
            agentType: "claude-code",
            projectName: "api",
            cwd: "/Users/dev/api",
            toolName: "bash",
            command: command,
            headline: "运行生产脚本",
            riskLevel: .medium,
            outcome: .policyConfirm
        )

        let draft = try XCTUnwrap(PolicyRulePrefillBuilder.fromAuditRecord(record))
        assertRegexMatches(draft.pattern, against: command)
        XCTAssertFalse(draft.pattern.contains("/var/folders"))
        XCTAssertFalse(draft.pattern.contains("8f9a0b1c"))
        XCTAssertEqual(draft.action, "confirm")
    }

    func testFromAuditRecordHandlesFilePathAndNonShellTool() throws {
        let filePathRecord = ApprovalAuditRecord(
            id: "audit-5",
            ts: 1_759_261_400_000,
            agentType: "codex",
            projectName: "web",
            cwd: "/Users/dev/web",
            toolName: "write_file",
            command: "/Users/dev/web/.env.production",
            headline: "修改生产环境变量",
            riskLevel: .high,
            outcome: .deny
        )
        let fileDraft = try XCTUnwrap(PolicyRulePrefillBuilder.fromAuditRecord(filePathRecord))
        assertRegexMatches(fileDraft.pattern, against: "/Users/dev/web/.env.production")
        XCTAssertFalse(fileDraft.pattern.contains("/Users/dev/web"))
        XCTAssertEqual(fileDraft.action, "deny")

        let mcpRecord = ApprovalAuditRecord(
            id: "audit-6",
            ts: 1_759_261_500_000,
            agentType: "claude-code",
            projectName: "web",
            cwd: "/Users/dev/web",
            toolName: "mcp_github_merge_pr",
            command: nil,
            headline: "合并 Pull Request",
            riskLevel: .medium,
            outcome: .fallbackNative
        )
        let mcpDraft = try XCTUnwrap(PolicyRulePrefillBuilder.fromAuditRecord(mcpRecord))
        assertRegexMatches(mcpDraft.pattern, against: "mcp_github_merge_pr")
        XCTAssertEqual(mcpDraft.action, "confirm")
    }

    func testFromAuditRecordReturnsNilForEmptyOrGenericShellWithoutContext() {
        let emptyRecord = ApprovalAuditRecord(
            id: "audit-empty",
            ts: 1_759_261_600_000,
            agentType: "codex",
            projectName: "",
            cwd: "",
            toolName: "",
            command: "   ",
            headline: "",
            riskLevel: .low,
            outcome: .allow
        )
        XCTAssertNil(PolicyRulePrefillBuilder.fromAuditRecord(emptyRecord))

        let genericShellOnly = ApprovalAuditRecord(
            id: "audit-shell-only",
            ts: 1_759_261_650_000,
            agentType: "codex",
            projectName: "",
            cwd: "",
            toolName: "bash",
            command: nil,
            headline: "",
            riskLevel: .low,
            outcome: .allow
        )
        XCTAssertNil(PolicyRulePrefillBuilder.fromAuditRecord(genericShellOnly))
    }

    // MARK: - 2. ManagedArtifactItem -> PolicyRulePrefillDraft

    func testFromManagedArtifactBuildsL3DraftForHandbookRuleWithCommandAndProse() throws {
        let commandRule = ManagedArtifactItem(
            id: "handbook-rule:no-force-push",
            category: .handbookRule,
            scope: .project,
            title: "禁止直接强推远端分支",
            description: "git · agentBuild",
            origin: "规范手册",
            targetPath: "/Users/dev/.vigil/handbook/projects/agentBuild/git.md",
            displayPath: "~/.vigil/handbook/projects/agentBuild/git.md",
            status: .active,
            removable: true,
            projectName: "agentBuild",
            projectCwd: "/Users/dev/work/agentBuild",
            preview: "严禁执行 `git push --force` 覆盖历史",
            effectiveness: ArtifactEffectivenessReport(
                status: .violated,
                badgeLabel: "出现破戒",
                detail: "生效后仍复发 2 次",
                suggestedAction: "upgrade_l3"
            )
        )

        let commandDraft = try XCTUnwrap(PolicyRulePrefillBuilder.fromManagedArtifact(commandRule))
        assertRegexMatches(commandDraft.pattern, against: "git push --force origin main")
        XCTAssertEqual(commandDraft.action, "deny")
        XCTAssertEqual(commandDraft.scope, .privateProject)
        XCTAssertEqual(commandDraft.workspaceCwd, "/Users/dev/work/agentBuild")
        XCTAssertTrue(commandDraft.reason.contains("禁止直接强推远端分支"))

        let proseRule = ManagedArtifactItem(
            id: "handbook-rule:test-before-commit",
            category: .handbookRule,
            scope: .global,
            title: "修改接口前必须跑单测",
            description: "规范手册提醒",
            origin: "规范手册",
            targetPath: "/Users/dev/.vigil/handbook/test.md",
            displayPath: "~/.vigil/handbook/test.md",
            status: .active,
            removable: true,
            effectiveness: ArtifactEffectivenessReport(
                status: .violated,
                badgeLabel: "出现破戒",
                detail: "生效后仍复发 3 次",
                suggestedAction: "upgrade_l3"
            )
        )

        let proseDraft = try XCTUnwrap(PolicyRulePrefillBuilder.fromManagedArtifact(proseRule))
        assertRegexMatches(proseDraft.pattern, against: "git commit -m fix")
        XCTAssertEqual(proseDraft.action, "confirm")
        XCTAssertEqual(proseDraft.scope, .global)
        XCTAssertTrue(proseDraft.reason.contains("修改接口前必须跑单测"))
    }

    func testFromManagedArtifactBuildsDraftForPolicyGuardJsonPreview() throws {
        let policyGuard = ManagedArtifactItem(
            id: "policy:global",
            category: .policyGuard,
            scope: .global,
            title: "全局硬门禁策略 (rules.json)",
            description: "~/.agentpulse/rules.json 全局强制拦截与交付契约规则",
            origin: "规则门禁",
            targetPath: "/Users/dev/.agentpulse/rules.json",
            displayPath: "~/.agentpulse/rules.json",
            status: .active,
            removable: true,
            preview: """
            {
              "commandGuards": [
                {
                  "id": "guard-release",
                  "pattern": "\\\\bmcak\\\\s+release\\\\b",
                  "action": "confirm",
                  "reason": "触发发版前需人工确认"
                }
              ]
            }
            """
        )

        let draft = try XCTUnwrap(PolicyRulePrefillBuilder.fromManagedArtifact(policyGuard))
        assertRegexMatches(draft.pattern, against: "mcak release 0.8.0")
        XCTAssertEqual(draft.action, "confirm")
        XCTAssertEqual(draft.reason, "触发发版前需人工确认")
        XCTAssertEqual(draft.ruleIdHint, "guard-release")
    }

    // MARK: - 3. Effectiveness Suggested Action Classification & Routing

    func testArtifactEffectivenessSuggestedActionMapping() {
        XCTAssertEqual(ArtifactEffectivenessAction(rawValue: "upgrade_l3"), .upgradeL3)
        XCTAssertEqual(ArtifactEffectivenessAction(rawValue: "narrow_or_remove"), .narrowOrRemove)
        XCTAssertEqual(ArtifactEffectivenessAction(rawValue: "uninstall_dormant"), .uninstallDormant)
        XCTAssertNil(ArtifactEffectivenessAction(rawValue: nil))
        XCTAssertNil(ArtifactEffectivenessAction(rawValue: "   "))
        XCTAssertNil(ArtifactEffectivenessAction(rawValue: "something_else"))
    }

    func testNarrowActionRoutingAndPolicyRuleMatching() throws {
        let rules = [
            PersistedCommandGuardSummary(
                id: "rule-rm",
                scope: .global,
                filePath: "/Users/dev/.agentpulse/rules.json",
                pattern: #"\brm\s+-[^\n]*r"#,
                action: "confirm",
                reason: "拦截 rm 命令",
                enabled: true,
                hitCount: 10
            ),
            PersistedCommandGuardSummary(
                id: "rule-proj",
                scope: .privateProject,
                filePath: "/Users/dev/.vigil/projects/app/rules.json",
                projectName: "app",
                cwd: "/Users/dev/app",
                pattern: #"\bmcak\s+release\b"#,
                action: "confirm",
                reason: "发布前确认",
                enabled: true,
                hitCount: 3
            ),
        ]

        let policyGuardByPath = ManagedArtifactItem(
            id: "policy:global",
            category: .policyGuard,
            scope: .global,
            title: "全局硬门禁策略",
            targetPath: "/Users/dev/.agentpulse/rules.json",
            displayPath: "~/.agentpulse/rules.json"
        )
        XCTAssertEqual(
            ManagedArtifactsView.narrowActionRoute(for: policyGuardByPath, persistedRules: rules),
            .rulesWorkbench
        )
        XCTAssertEqual(
            PolicyRuleArtifactMatcher.matchRule(for: policyGuardByPath, in: rules)?.id,
            "rule-rm"
        )

        let matchedByPrefixedId = ManagedArtifactItem(
            id: "policy-rule:rule-proj",
            category: .handbookRule,
            scope: .project,
            title: "发布规则",
            targetPath: "/Users/dev/.vigil/handbook/release.md",
            displayPath: "~/.vigil/handbook/release.md"
        )
        XCTAssertEqual(
            PolicyRuleArtifactMatcher.matchRule(for: matchedByPrefixedId, in: rules)?.id,
            "rule-proj"
        )
        XCTAssertEqual(
            ManagedArtifactsView.narrowActionRoute(for: matchedByPrefixedId, persistedRules: rules),
            .rulesWorkbench
        )

        let handbookFileItem = ManagedArtifactItem(
            id: "handbook-rule:arch",
            category: .handbookRule,
            scope: .global,
            title: "架构约束",
            targetPath: "/Users/dev/.vigil/handbook/arch.md",
            displayPath: "~/.vigil/handbook/arch.md"
        )
        XCTAssertEqual(
            ManagedArtifactsView.narrowActionRoute(for: handbookFileItem, persistedRules: rules),
            .openFile(URL(fileURLWithPath: "/Users/dev/.vigil/handbook/arch.md"))
        )
    }

    // MARK: - 4. Cross-tab Navigation Handoff & View Init Compatibility

    func testSettingsNavigationPolicyRuleHandoff() throws {
        let navigation = SettingsNavigationModel(initialTab: .about)
        let draft = PolicyRulePrefillDraft(
            pattern: #"\bgit\s+push\b[^\n]*--force\b"#,
            action: "deny",
            reason: "禁止强推"
        )

        navigation.openPolicyRuleDraft(draft)
        XCTAssertEqual(navigation.selectedTab, .rulesAndAudit)
        XCTAssertEqual(navigation.rulesSubtab, .vigilPreGate)
        XCTAssertEqual(navigation.policyRuleHandoffNonce, 1)
        XCTAssertEqual(navigation.consumePendingPolicyRuleDraft(), draft)
        XCTAssertNil(navigation.consumePendingPolicyRuleDraft())

        let guardItem = ManagedArtifactItem(
            id: "policy:global",
            category: .policyGuard,
            scope: .global,
            title: "全局规则",
            targetPath: "/Users/dev/.agentpulse/rules.json",
            displayPath: "~/.agentpulse/rules.json"
        )
        navigation.inspectPolicyGuardArtifact(guardItem)
        XCTAssertEqual(navigation.selectedTab, .rulesAndAudit)
        XCTAssertEqual(navigation.rulesSubtab, .vigilPreGate)
        XCTAssertEqual(navigation.policyRuleHandoffNonce, 2)
        XCTAssertEqual(navigation.consumePendingInspectPolicyArtifact(), guardItem)
        XCTAssertNil(navigation.consumePendingInspectPolicyArtifact())
    }

    func testDefaultParameterViewsRenderOffscreen() throws {
        let store = makeIsolatedStore()
        let draft = PolicyRulePrefillDraft(
            pattern: #"\bmcak\s+release\b"#,
            action: "confirm",
            reason: "发版确认",
            sampleCommand: "mcak release 0.1.5"
        )

        let rulesView = RulesAndAuditView(store: store, initialPrefillDraft: draft)
            .padding(24)
            .frame(width: 780, height: 820, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let rulesRenderer = ImageRenderer(content: rulesView)
        rulesRenderer.scale = 1.0
        XCTAssertNotNil(rulesRenderer.cgImage)

        let artifactsView = ManagedArtifactsView(store: store)
            .padding(24)
            .frame(width: 780, height: 640, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let artifactsRenderer = ImageRenderer(content: artifactsView)
        artifactsRenderer.scale = 1.0
        XCTAssertNotNil(artifactsRenderer.cgImage)
    }
}
