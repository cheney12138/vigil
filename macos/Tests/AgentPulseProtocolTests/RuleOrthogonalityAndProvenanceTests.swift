import Foundation
import XCTest

@testable import AgentPulseNotch

final class RuleOrthogonalityAndProvenanceTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "RuleOrthogonalityAndProvenanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func makeTempGuardConfigURL() throws -> (URL, URL) {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-guard-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent("guard-config.json", isDirectory: false)
        return (dir, url)
    }

    // MARK: - 1. Protocol Models

    func testInteractionRequestDecodesAndEncodesRuleProvenanceFields() throws {
        let raw = """
        {
          "requestId": "req-prov-1",
          "kind": "permission",
          "agentType": "antigravity",
          "sessionId": "s-1",
          "cwd": "/Users/dev/work/app",
          "projectName": "app",
          "toolName": "run_command",
          "createdAt": 1000,
          "expiresAt": 61000,
          "command": "git push origin main",
          "reason": "推送确认",
          "origin": "vigil_policy_hook",
          "policyRuleLabel": "vigil-preset-confirm-git-push",
          "policyRuleSource": "command_guard",
          "policyRuleOriginScope": "global"
        }
        """
        let decoded = try JSONDecoder().decode(InteractionRequest.self, from: Data(raw.utf8))
        XCTAssertEqual(decoded.policyRuleSource, .commandGuard)
        XCTAssertEqual(decoded.policyRuleOriginScope, .global)

        let reencoded = try JSONEncoder().encode(decoded)
        let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: reencoded) as? [String: Any])
        XCTAssertEqual(obj["policyRuleSource"] as? String, "command_guard")
        XCTAssertEqual(obj["policyRuleOriginScope"] as? String, "global")

        // Verify all enum wire values
        XCTAssertEqual(InteractionPolicyRuleSource.dangerousCommand.rawValue, "dangerous_command")
        XCTAssertEqual(InteractionPolicyRuleSource.gitPushRelease.rawValue, "git_push_release")
        XCTAssertEqual(InteractionPolicyRuleSource.headlessGit.rawValue, "headless_git")
        XCTAssertEqual(InteractionPolicyRuleSource.securityGuard.rawValue, "security_guard")
        XCTAssertEqual(InteractionPolicyRuleSource.immuneGuard.rawValue, "immune_guard")
        XCTAssertEqual(InteractionPolicyRuleSource.skillGate.rawValue, "skill_gate")
        XCTAssertEqual(InteractionPolicyRuleSource.commandGuard.rawValue, "command_guard")
        XCTAssertEqual(InteractionPolicyRuleOriginScope.global.rawValue, "global")
        XCTAssertEqual(InteractionPolicyRuleOriginScope.privateProject.rawValue, "private_project")
        XCTAssertEqual(InteractionPolicyRuleOriginScope.repo.rawValue, "repo")

        let gitPushReqRaw = """
        {
          "requestId": "req-git-push-1",
          "kind": "permission",
          "policyRuleSource": "git_push_release",
          "policyRuleLabel": "内置推送与发版门禁"
        }
        """
        let gitPushDecoded = try JSONDecoder().decode(InteractionRequest.self, from: Data(gitPushReqRaw.utf8))
        XCTAssertEqual(gitPushDecoded.policyRuleSource, .gitPushRelease)
    }

    func testInteractionRequestToleratesUnknownOrMissingProvenanceFields() throws {
        let legacyRaw = """
        {
          "requestId": "req-legacy",
          "kind": "permission",
          "policyRuleSource": "future_unknown_source",
          "policyRuleOriginScope": "future_scope"
        }
        """
        let decoded = try JSONDecoder().decode(InteractionRequest.self, from: Data(legacyRaw.utf8))
        XCTAssertNil(decoded.policyRuleSource)
        XCTAssertNil(decoded.policyRuleOriginScope)
    }

    func testRuntimeGuardrailConfigEncodesTrustedAndDangerousExcludeProjectsIfPresent() throws {
        let omittedData = try JSONEncoder().encode(IpcClientMessage.runtimeGuardrailConfig(enabled: true))
        let omittedObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: omittedData) as? [String: Any])
        XCTAssertNil(omittedObj["trustedProjects"])
        XCTAssertNil(omittedObj["dangerousCommandExcludeProjects"])
        XCTAssertNil(omittedObj["gitPushAndReleaseGuardEnabled"])
        XCTAssertNil(omittedObj["gitPushAndReleaseExcludeProjects"])

        let includedData = try JSONEncoder().encode(
            IpcClientMessage.runtimeGuardrailConfig(
                gitPushAndReleaseGuardEnabled: true,
                trustedProjects: ["/Users/dev/work/a"],
                dangerousCommandExcludeProjects: ["/Users/dev/work/b"],
                gitPushAndReleaseExcludeProjects: ["/Users/dev/work/c"]
            )
        )
        let includedObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: includedData) as? [String: Any])
        XCTAssertEqual(includedObj["trustedProjects"] as? [String], ["/Users/dev/work/a"])
        XCTAssertEqual(includedObj["dangerousCommandExcludeProjects"] as? [String], ["/Users/dev/work/b"])
        XCTAssertEqual(includedObj["gitPushAndReleaseGuardEnabled"] as? Bool, true)
        XCTAssertEqual(includedObj["gitPushAndReleaseExcludeProjects"] as? [String], ["/Users/dev/work/c"])
    }

    // MARK: - 2. PulseStore Persistence & Reset

    @MainActor
    func testPulseStoreReadsWritesNormalizesAndResetsGuardProjectPaths() throws {
        let (dir, configURL) = try makeTempGuardConfigURL()
        defer { try? FileManager.default.removeItem(at: dir) }

        // Missing file -> nil
        XCTAssertNil(PulseStore.readGuardProjectPaths(from: configURL, key: "trustedProjects"))

        // Seed file with untrimmed / duplicate / trailing-slash entries (and omit dangerousCommandExcludeProjects)
        let seed: [String: Any] = [
            "trustedProjects": [" /Users/dev/work/alpha/ ", "/Users/dev/work/alpha", "", "~/work/beta/", "/"],
            "dangerousCommandGuardEnabled": true,
        ]
        try JSONSerialization.data(withJSONObject: seed).write(to: configURL)

        XCTAssertEqual(
            PulseStore.readGuardProjectPaths(from: configURL, key: "trustedProjects"),
            ["/Users/dev/work/alpha", "~/work/beta", "/"]
        )
        XCTAssertNil(PulseStore.readGuardProjectPaths(from: configURL, key: "dangerousCommandExcludeProjects"))

        let defaults = makeIsolatedDefaults()
        defaults.set(["/Users/dev/work/fallback/"], forKey: VigilPreferenceKeys.dangerousCommandExcludeProjects)

        let store = PulseStore(
            socketPath: "/tmp/nonexistent-vigil-\(UUID().uuidString).sock",
            userDefaults: defaults,
            guardConfigURL: configURL
        )

        XCTAssertEqual(store.trustedProjects, ["/Users/dev/work/alpha", "~/work/beta", "/"])
        XCTAssertEqual(store.dangerousCommandExcludeProjects, ["/Users/dev/work/fallback"])

        store.addTrustedProject("/Users/dev/work/gamma/")
        store.addDangerousCommandExcludedProject("/Users/dev/work/delta/")
        XCTAssertEqual(store.trustedProjects, ["/Users/dev/work/alpha", "~/work/beta", "/", "/Users/dev/work/gamma"])
        XCTAssertEqual(store.dangerousCommandExcludeProjects, ["/Users/dev/work/fallback", "/Users/dev/work/delta"])

        // Verify persisted to guard-config.json and UserDefaults
        let diskObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as? [String: Any]
        )
        XCTAssertEqual(
            diskObj["trustedProjects"] as? [String],
            ["/Users/dev/work/alpha", "~/work/beta", "/", "/Users/dev/work/gamma"]
        )
        XCTAssertEqual(
            diskObj["dangerousCommandExcludeProjects"] as? [String],
            ["/Users/dev/work/fallback", "/Users/dev/work/delta"]
        )
        XCTAssertEqual(
            defaults.stringArray(forKey: VigilPreferenceKeys.trustedProjects),
            ["/Users/dev/work/alpha", "~/work/beta", "/", "/Users/dev/work/gamma"]
        )

        // Reset clears both arrays in memory, UserDefaults, and guard-config.json
        store.resetPreferencesToDefaults()
        XCTAssertEqual(store.trustedProjects, [])
        XCTAssertEqual(store.dangerousCommandExcludeProjects, [])
        XCTAssertEqual(defaults.stringArray(forKey: VigilPreferenceKeys.trustedProjects), [])
        XCTAssertEqual(defaults.stringArray(forKey: VigilPreferenceKeys.dangerousCommandExcludeProjects), [])
        let resetObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as? [String: Any]
        )
        XCTAssertEqual(resetObj["trustedProjects"] as? [String], [])
        XCTAssertEqual(resetObj["dangerousCommandExcludeProjects"] as? [String], [])
    }

    @MainActor
    func testPulseStoreReadsWritesAndResetsGitPushAndReleaseGuardState() throws {
        let (dir, configURL) = try makeTempGuardConfigURL()
        defer { try? FileManager.default.removeItem(at: dir) }

        XCTAssertNil(PulseStore.readGuardBoolField(from: configURL, key: "gitPushAndReleaseGuardEnabled"))

        let seed: [String: Any] = [
            "gitPushAndReleaseGuardEnabled": true,
            "gitPushAndReleaseExcludeProjects": [" /Users/dev/work/push-exempt/ ", "/Users/dev/work/push-exempt"],
            "nonBoolField": 1,
        ]
        try JSONSerialization.data(withJSONObject: seed).write(to: configURL)

        XCTAssertEqual(PulseStore.readGuardBoolField(from: configURL, key: "gitPushAndReleaseGuardEnabled"), true)
        XCTAssertNil(PulseStore.readGuardBoolField(from: configURL, key: "nonBoolField"))
        XCTAssertNil(PulseStore.readGuardBoolField(from: configURL, key: "missingKey"))

        let defaults = makeIsolatedDefaults()
        let store = PulseStore(
            socketPath: "/tmp/nonexistent-vigil-\(UUID().uuidString).sock",
            userDefaults: defaults,
            guardConfigURL: configURL
        )

        XCTAssertTrue(store.gitPushAndReleaseGuardEnabled)
        XCTAssertEqual(store.gitPushAndReleaseExcludeProjects, ["/Users/dev/work/push-exempt"])

        store.addGitPushAndReleaseExcludedProject("/Users/dev/work/release-exempt/")
        store.setGitPushAndReleaseGuardEnabled(false)

        XCTAssertFalse(store.gitPushAndReleaseGuardEnabled)
        XCTAssertEqual(
            store.gitPushAndReleaseExcludeProjects,
            ["/Users/dev/work/push-exempt", "/Users/dev/work/release-exempt"]
        )

        let diskObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as? [String: Any]
        )
        XCTAssertEqual(diskObj["gitPushAndReleaseGuardEnabled"] as? Bool, false)
        XCTAssertEqual(
            diskObj["gitPushAndReleaseExcludeProjects"] as? [String],
            ["/Users/dev/work/push-exempt", "/Users/dev/work/release-exempt"]
        )

        store.setGitPushAndReleaseGuardEnabled(true)
        store.resetPreferencesToDefaults()

        XCTAssertFalse(store.gitPushAndReleaseGuardEnabled)
        XCTAssertEqual(store.gitPushAndReleaseExcludeProjects, [])
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.gitPushAndReleaseGuardEnabled))
        XCTAssertEqual(defaults.stringArray(forKey: VigilPreferenceKeys.gitPushAndReleaseExcludeProjects), [])
        let resetObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as? [String: Any]
        )
        XCTAssertEqual(resetObj["gitPushAndReleaseGuardEnabled"] as? Bool, false)
        XCTAssertEqual(resetObj["gitPushAndReleaseExcludeProjects"] as? [String], [])
    }

    // MARK: - 3. BalancedGuardrailPack Orthogonality & AutoGuardOverlapClassifier

    func testAutoGuardOverlapClassifierDetectsRedundantUpgradedAndNonOverlapping() {
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "vigil-preset-deny-force-push",
                pattern: "custom",
                action: "deny",
                dangerousCommandGuardEnabled: true
            ),
            .upgradedToDeny
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "vigil-preset-confirm-destructive-git",
                pattern: "custom",
                action: "confirm",
                dangerousCommandGuardEnabled: true
            ),
            .redundantConfirm
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-rm-rf",
                pattern: #"rm\s+-rf\s+/"#,
                action: "deny",
                dangerousCommandGuardEnabled: true
            ),
            .upgradedToDeny
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-kill",
                pattern: #"kill\s+-9"#,
                action: "confirm",
                dangerousCommandGuardEnabled: true
            ),
            .redundantConfirm
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-sudo",
                pattern: #"\bsudo\b"#,
                action: "confirm",
                dangerousCommandGuardEnabled: false
            ),
            .none
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "vigil-preset-confirm-git-push",
                pattern: #"\bgit\s+push\b"#,
                action: "confirm",
                dangerousCommandGuardEnabled: true
            ),
            .none
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "vigil-preset-confirm-git-push",
                pattern: "custom",
                action: "confirm",
                dangerousCommandGuardEnabled: false,
                gitPushAndReleaseGuardEnabled: true
            ),
            .redundantConfirm
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "vigil-preset-confirm-merge-to-master",
                pattern: "custom",
                action: "confirm",
                dangerousCommandGuardEnabled: false,
                gitPushAndReleaseGuardEnabled: true
            ),
            .redundantConfirm
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "vigil-preset-confirm-release-deploy",
                pattern: "custom",
                action: "confirm",
                dangerousCommandGuardEnabled: false,
                gitPushAndReleaseGuardEnabled: true
            ),
            .redundantConfirm
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-push-regex",
                pattern: #"\bgit\s+push\b"#,
                action: "deny",
                dangerousCommandGuardEnabled: false,
                gitPushAndReleaseGuardEnabled: true
            ),
            .upgradedToDeny
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-publish",
                pattern: #"\b(?:npm\s+publish|mcak\s+release|kubectl\s+apply|terraform\s+apply)\b"#,
                action: "confirm",
                dangerousCommandGuardEnabled: false,
                gitPushAndReleaseGuardEnabled: true
            ),
            .redundantConfirm
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "vigil-preset-confirm-git-push",
                pattern: #"\bgit\s+push\b"#,
                action: "confirm",
                dangerousCommandGuardEnabled: false,
                gitPushAndReleaseGuardEnabled: false
            ),
            .none
        )
    }

    // MARK: - 4. InteractionPromptCard Provenance, Navigation & 1-Click Project Exclusion

    func testRuleProvenanceResolutionBadgeAndNavigationTargets() {
        let globalRule = PersistedCommandGuardSummary(
            id: "r-global",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: #"git\s+push"#,
            action: "confirm",
            reason: "push confirm",
            enabled: true,
            hitCount: 0
        )
        let repoRule = PersistedCommandGuardSummary(
            id: "r-repo",
            scope: .repo,
            filePath: "/Users/dev/work/app/.agentpulse/rules.json",
            pattern: #"deploy"#,
            action: "confirm",
            reason: "repo deploy",
            enabled: true,
            hitCount: 0
        )
        let rules = [globalRule, repoRule]

        let dangerousReq = InteractionRequest(
            requestId: "1",
            kind: .permission,
            policyRuleSource: .dangerousCommand
        )
        let dangerousProv = InteractionPromptCard.resolveRuleProvenance(request: dangerousReq, persistedRules: rules)
        XCTAssertEqual(dangerousProv, .autoGuardDangerousCommand)
        XCTAssertEqual(InteractionPromptCard.provenanceBadgeTitle(for: dangerousProv), "自动护栏 · 高危命令")
        XCTAssertEqual(
            InteractionPromptCard.rulesNavigationTarget(for: dangerousProv),
            .autoGuard(anchorId: SettingsNavigationModel.autoGuardDangerousCommandAnchorId)
        )

        let gitPushReleaseReq = InteractionRequest(
            requestId: "1b",
            kind: .permission,
            policyRuleSource: .gitPushRelease
        )
        let gitPushReleaseProv = InteractionPromptCard.resolveRuleProvenance(request: gitPushReleaseReq, persistedRules: rules)
        XCTAssertEqual(gitPushReleaseProv, .autoGuardGitPushRelease)
        XCTAssertEqual(InteractionPromptCard.provenanceBadgeTitle(for: gitPushReleaseProv), "自动护栏 · 推送与发版")
        XCTAssertEqual(
            InteractionPromptCard.provenanceHelpText(for: gitPushReleaseProv),
            "来源：自动护栏 → 远端推送、合入主干与发版确认"
        )
        XCTAssertEqual(
            InteractionPromptCard.rulesNavigationTarget(for: gitPushReleaseProv),
            .autoGuard(anchorId: SettingsNavigationModel.autoGuardGitPushReleaseAnchorId)
        )

        let headlessReq = InteractionRequest(
            requestId: "2",
            kind: .permission,
            policyRuleSource: .headlessGit
        )
        let headlessProv = InteractionPromptCard.resolveRuleProvenance(request: headlessReq, persistedRules: rules)
        XCTAssertEqual(headlessProv, .autoGuardHeadlessGit)
        XCTAssertEqual(InteractionPromptCard.provenanceBadgeTitle(for: headlessProv), "自动护栏 · 后台防乱推")
        XCTAssertEqual(
            InteractionPromptCard.rulesNavigationTarget(for: headlessProv),
            .autoGuard(anchorId: SettingsNavigationModel.autoGuardHeadlessGitAnchorId)
        )

        let secretReq = InteractionRequest(
            requestId: "3",
            kind: .permission,
            policyRuleSource: .securityGuard
        )
        let secretProv = InteractionPromptCard.resolveRuleProvenance(request: secretReq, persistedRules: rules)
        XCTAssertEqual(secretProv, .autoGuardSecret)
        XCTAssertEqual(InteractionPromptCard.provenanceBadgeTitle(for: secretProv), "自动护栏 · 凭据保护")
        XCTAssertEqual(
            InteractionPromptCard.rulesNavigationTarget(for: secretProv),
            .autoGuard(anchorId: SettingsNavigationModel.autoGuardSecretAnchorId)
        )

        let immuneReq = InteractionRequest(
            requestId: "4",
            kind: .permission,
            policyRuleSource: .immuneGuard
        )
        let immuneProv = InteractionPromptCard.resolveRuleProvenance(request: immuneReq, persistedRules: rules)
        XCTAssertEqual(immuneProv, .autoGuardImmune)
        XCTAssertEqual(InteractionPromptCard.provenanceBadgeTitle(for: immuneProv), "自动护栏 · 免疫护栏")
        XCTAssertEqual(
            InteractionPromptCard.rulesNavigationTarget(for: immuneProv),
            .autoGuard(anchorId: SettingsNavigationModel.autoGuardImmuneAnchorId)
        )

        let commandGlobalReq = InteractionRequest(
            requestId: "5",
            kind: .permission,
            policyRuleLabel: "r-global",
            policyRuleSource: .commandGuard,
            policyRuleOriginScope: .global
        )
        let commandGlobalProv = InteractionPromptCard.resolveRuleProvenance(request: commandGlobalReq, persistedRules: rules)
        XCTAssertEqual(commandGlobalProv, .customRuleGlobal(ruleId: "r-global"))
        XCTAssertEqual(InteractionPromptCard.provenanceBadgeTitle(for: commandGlobalProv), "自定义规则 · 全局")
        XCTAssertEqual(
            InteractionPromptCard.rulesNavigationTarget(for: commandGlobalProv),
            .customRule(ruleId: "r-global")
        )

        // Legacy daemon fallback (no policyRuleSource)
        let legacyRepoReq = InteractionRequest(
            requestId: "6",
            kind: .permission,
            policyRuleLabel: "r-repo"
        )
        XCTAssertEqual(
            InteractionPromptCard.resolveRuleProvenance(request: legacyRepoReq, persistedRules: rules),
            .repoRule(ruleId: "r-repo")
        )

        let legacyDangerousReq = InteractionRequest(
            requestId: "7",
            kind: .permission,
            policyRuleLabel: "内置高危命令门禁"
        )
        XCTAssertEqual(
            InteractionPromptCard.resolveRuleProvenance(request: legacyDangerousReq, persistedRules: rules),
            .autoGuardDangerousCommand
        )

        let legacyGitPushReleaseReq = InteractionRequest(
            requestId: "7b",
            kind: .permission,
            policyRuleLabel: "内置推送与发版门禁"
        )
        XCTAssertEqual(
            InteractionPromptCard.resolveRuleProvenance(request: legacyGitPushReleaseReq, persistedRules: rules),
            .autoGuardGitPushRelease
        )

        let legacyPrivateReq = InteractionRequest(
            requestId: "8",
            kind: .permission,
            reason: "【项目安全确认】禁止执行"
        )
        XCTAssertEqual(
            InteractionPromptCard.resolveRuleProvenance(request: legacyPrivateReq, persistedRules: rules),
            .customRulePrivateProject(ruleId: nil)
        )

        let legacySecretReq = InteractionRequest(
            requestId: "9",
            kind: .permission,
            policyRuleLabel: "secret_env_exfil"
        )
        XCTAssertEqual(
            InteractionPromptCard.resolveRuleProvenance(request: legacySecretReq, persistedRules: rules),
            .autoGuardSecret
        )
    }

    func testCanExcludeCurrentProjectForRuleEligibility() {
        let globalConfirm = PersistedCommandGuardSummary(
            id: "g-confirm",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: #"git\s+push"#,
            action: "confirm",
            reason: "confirm push",
            enabled: true,
            hitCount: 0
        )
        let globalDeny = PersistedCommandGuardSummary(
            id: "g-deny",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: #"rm\s+-rf"#,
            action: "deny",
            reason: "deny rm",
            enabled: true,
            hitCount: 0
        )
        let repoConfirm = PersistedCommandGuardSummary(
            id: "r-confirm",
            scope: .repo,
            filePath: "/repo/.agentpulse/rules.json",
            pattern: #"deploy"#,
            action: "confirm",
            reason: "repo rule",
            enabled: true,
            hitCount: 0
        )
        let rules = [globalConfirm, globalDeny, repoConfirm]

        // Eligible: dangerous command guard & git push/release guard
        XCTAssertTrue(
            InteractionPromptCard.canExcludeCurrentProjectForRule(
                origin: .vigilPolicyHook,
                provenance: .autoGuardDangerousCommand,
                cwd: "/Users/dev/work/app",
                persistedRules: rules,
                isQuestionMode: false,
                isAxDrivenTransport: false,
                isOpenHostOnlyMode: false
            )
        )
        XCTAssertTrue(
            InteractionPromptCard.canExcludeCurrentProjectForRule(
                origin: .vigilPolicyHook,
                provenance: .autoGuardGitPushRelease,
                cwd: "/Users/dev/work/app",
                persistedRules: rules,
                isQuestionMode: false,
                isAxDrivenTransport: false,
                isOpenHostOnlyMode: false
            )
        )
        // Eligible: global confirm rule
        XCTAssertTrue(
            InteractionPromptCard.canExcludeCurrentProjectForRule(
                origin: .vigilPolicyHook,
                provenance: .customRuleGlobal(ruleId: "g-confirm"),
                cwd: "/Users/dev/work/app",
                persistedRules: rules,
                isQuestionMode: false,
                isAxDrivenTransport: false,
                isOpenHostOnlyMode: false
            )
        )
        // Not eligible: global deny rule
        XCTAssertFalse(
            InteractionPromptCard.canExcludeCurrentProjectForRule(
                origin: .vigilPolicyHook,
                provenance: .customRuleGlobal(ruleId: "g-deny"),
                cwd: "/Users/dev/work/app",
                persistedRules: rules,
                isQuestionMode: false,
                isAxDrivenTransport: false,
                isOpenHostOnlyMode: false
            )
        )
        // Not eligible: repo rule, secret guard, headless git, immune guard, private project
        for ineligible: InteractionPromptCard.ApprovalRuleProvenance in [
            .repoRule(ruleId: "r-confirm"),
            .autoGuardSecret,
            .autoGuardHeadlessGit,
            .autoGuardImmune,
            .skillGate,
            .customRulePrivateProject(ruleId: "p-1"),
            .unknownVigilRule,
        ] {
            XCTAssertFalse(
                InteractionPromptCard.canExcludeCurrentProjectForRule(
                    origin: .vigilPolicyHook,
                    provenance: ineligible,
                    cwd: "/Users/dev/work/app",
                    persistedRules: rules,
                    isQuestionMode: false,
                    isAxDrivenTransport: false,
                    isOpenHostOnlyMode: false
                ),
                "Expected \(ineligible) to be ineligible for 1-click project exclusion"
            )
        }
        // Not eligible: empty cwd / hostNative / question mode / ax transport / openHostOnly
        XCTAssertFalse(
            InteractionPromptCard.canExcludeCurrentProjectForRule(
                origin: .vigilPolicyHook,
                provenance: .autoGuardDangerousCommand,
                cwd: "   ",
                persistedRules: rules,
                isQuestionMode: false,
                isAxDrivenTransport: false,
                isOpenHostOnlyMode: false
            )
        )
        XCTAssertFalse(
            InteractionPromptCard.canExcludeCurrentProjectForRule(
                origin: .hostNativePrompt,
                provenance: .autoGuardDangerousCommand,
                cwd: "/Users/dev/work/app",
                persistedRules: rules,
                isQuestionMode: false,
                isAxDrivenTransport: false,
                isOpenHostOnlyMode: false
            )
        )
    }

    @MainActor
    func testSettingsNavigationModelPendingInspectPolicyRuleIdQueue() {
        _ = SettingsNavigationModel.consumePendingInspectPolicyRuleId()
        SettingsNavigationModel.requestPendingInspectPolicyRuleId("rule-abc")
        XCTAssertEqual(SettingsNavigationModel.consumePendingInspectPolicyRuleId(), "rule-abc")
        XCTAssertNil(SettingsNavigationModel.consumePendingInspectPolicyRuleId())
    }

    func testRulesAndAuditViewRemovesPresetPackAndHostsGitPushReleaseGuard() throws {
        let testFileURL = URL(fileURLWithPath: #filePath)
        let repoMacOSURL = testFileURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let viewURL = repoMacOSURL
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/RulesAndAuditView.swift")
        let source = try String(contentsOf: viewURL, encoding: .utf8)

        XCTAssertFalse(source.contains("balancedPresetPackSection"))
        XCTAssertFalse(source.contains("balancedPresetPackBody"))
        XCTAssertFalse(source.contains("isPresetPackExpanded"))
        XCTAssertFalse(source.contains("常用规则模板"))
        XCTAssertTrue(source.contains("autoGuardGitPushReleaseAnchorId"))
        XCTAssertTrue(source.contains("远端推送、合入主干与发版确认"))
    }
}
