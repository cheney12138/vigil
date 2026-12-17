import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class CodeAndContractRulesUITests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "CodeAndContractRulesUITests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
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

    @MainActor
    private func renderWithNSHostingView<Content: View>(_ view: Content, width: CGFloat = 760) -> NSSize {
        let root = view
            .frame(width: width)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let hostingView = NSHostingView(rootView: root)
        hostingView.appearance = NSAppearance(named: .darkAqua)
        let fittingSize = hostingView.fittingSize
        let resolvedHeight = max(fittingSize.height, 1)
        hostingView.frame = NSRect(x: 0, y: 0, width: width, height: resolvedHeight)
        hostingView.layoutSubtreeIfNeeded()
        return hostingView.fittingSize
    }

    // MARK: - 1. Tolerant JSON Decoding

    func testPersistedCodeRuleSummaryTolerantDecoding() throws {
        let minimalJson = """
        {
          "scope": "future_unknown_scope",
          "files": ["src/domain/**"],
          "reason": "领域层禁止直接访问文件系统"
        }
        """
        let minimal = try JSONDecoder().decode(PersistedCodeRuleSummary.self, from: Data(minimalJson.utf8))
        XCTAssertFalse(minimal.id.isEmpty)
        XCTAssertEqual(minimal.scope, .global)
        XCTAssertEqual(minimal.filePath, "")
        XCTAssertNil(minimal.projectName)
        XCTAssertNil(minimal.cwd)
        XCTAssertEqual(minimal.files, ["src/domain/**"])
        XCTAssertEqual(minimal.exclude, [])
        XCTAssertNil(minimal.forbidPattern)
        XCTAssertFalse(minimal.protectPath)
        XCTAssertTrue(minimal.ignoreCommentLines)
        XCTAssertEqual(minimal.severity, "red")
        XCTAssertEqual(minimal.reason, "领域层禁止直接访问文件系统")
        XCTAssertNil(minimal.fixHint)
        XCTAssertTrue(minimal.enabled)
        XCTAssertNil(minimal.source)
        XCTAssertNil(minimal.assetId)
        XCTAssertEqual(minimal.hitCount, 0)

        let fullJson = """
        {
          "id": "code-rule-1",
          "scope": "private_project",
          "filePath": "/Users/dev/.vigil/projects/p1/rules.json",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/agentBuild",
          "files": ["src/domain/**/*.ts"],
          "exclude": ["**/*.test.ts"],
          "forbidPattern": "node:fs",
          "protectPath": false,
          "ignoreCommentLines": false,
          "severity": "amber",
          "reason": "禁止领域层引入 node:fs",
          "fixHint": "改用 Ports 抽象接口",
          "enabled": false,
          "source": "smartflow",
          "assetId": "asset-42",
          "hitCount": 7
        }
        """
        let full = try JSONDecoder().decode(PersistedCodeRuleSummary.self, from: Data(fullJson.utf8))
        XCTAssertEqual(full.id, "code-rule-1")
        XCTAssertEqual(full.scope, .privateProject)
        XCTAssertEqual(full.filePath, "/Users/dev/.vigil/projects/p1/rules.json")
        XCTAssertEqual(full.projectName, "agentBuild")
        XCTAssertEqual(full.cwd, "/Users/dev/agentBuild")
        XCTAssertEqual(full.files, ["src/domain/**/*.ts"])
        XCTAssertEqual(full.exclude, ["**/*.test.ts"])
        XCTAssertEqual(full.forbidPattern, "node:fs")
        XCTAssertFalse(full.protectPath)
        XCTAssertFalse(full.ignoreCommentLines)
        XCTAssertEqual(full.severity, "amber")
        XCTAssertEqual(full.reason, "禁止领域层引入 node:fs")
        XCTAssertEqual(full.fixHint, "改用 Ports 抽象接口")
        XCTAssertFalse(full.enabled)
        XCTAssertEqual(full.source, "smartflow")
        XCTAssertEqual(full.assetId, "asset-42")
        XCTAssertEqual(full.hitCount, 7)
    }

    func testPersistedDeliveryContractSummaryAndSnapshotTolerantDecoding() throws {
        let minimalContractJson = """
        {
          "whenModified": ["macos/Sources/**/*.swift"],
          "requireVerify": ["swift\\\\s+test"],
          "label": "Swift 编译与单测",
          "verifyHint": "swift test --package-path macos"
        }
        """
        let minimalContract = try JSONDecoder().decode(
            PersistedDeliveryContractSummary.self,
            from: Data(minimalContractJson.utf8)
        )
        XCTAssertFalse(minimalContract.id.isEmpty)
        XCTAssertEqual(minimalContract.scope, .global)
        XCTAssertEqual(minimalContract.filePath, "")
        XCTAssertEqual(minimalContract.whenModified, ["macos/Sources/**/*.swift"])
        XCTAssertEqual(minimalContract.exclude, [])
        XCTAssertEqual(minimalContract.requireVerify, [#"swift\s+test"#])
        XCTAssertEqual(minimalContract.label, "Swift 编译与单测")
        XCTAssertEqual(minimalContract.verifyHint, "swift test --package-path macos")
        XCTAssertTrue(minimalContract.enabled)
        XCTAssertEqual(minimalContract.hitCount, 0)

        let snapshotJson = """
        {
          "records": [],
          "activeRules": [],
          "persistedRules": [],
          "persistedCodeRules": [
            {
              "id": "cr-1",
              "scope": "repo",
              "filePath": "/repo/.agentpulse/rules.json",
              "projectName": "agentBuild",
              "cwd": "/repo",
              "files": ["src/domain/**"],
              "protectPath": true,
              "severity": "red",
              "reason": "禁止擅改领域内核",
              "enabled": true,
              "hitCount": 2
            }
          ],
          "persistedDeliveryContracts": [
            {
              "id": "dc-1",
              "scope": "private_project",
              "filePath": "/Users/dev/.vigil/projects/p1/rules.json",
              "projectName": "agentBuild",
              "cwd": "/repo",
              "whenModified": ["src/**/*.ts"],
              "exclude": ["**/*.md"],
              "requireVerify": ["npm\\\\s+run\\\\s+typecheck", "npx\\\\s+vitest\\\\s+run"],
              "label": "TS 类型与单测必检",
              "verifyHint": "npm run typecheck && npx vitest run",
              "enabled": true,
              "source": "smartflow",
              "hitCount": 5
            }
          ],
          "ts": 1759260500000
        }
        """
        let snapshot = try JSONDecoder().decode(ApprovalAuditSnapshot.self, from: Data(snapshotJson.utf8))
        XCTAssertEqual(snapshot.persistedCodeRules.count, 1)
        XCTAssertEqual(snapshot.persistedCodeRules[0].id, "cr-1")
        XCTAssertEqual(snapshot.persistedCodeRules[0].scope, .repo)
        XCTAssertTrue(snapshot.persistedCodeRules[0].protectPath)
        XCTAssertEqual(snapshot.persistedCodeRules[0].hitCount, 2)

        XCTAssertEqual(snapshot.persistedDeliveryContracts.count, 1)
        XCTAssertEqual(snapshot.persistedDeliveryContracts[0].id, "dc-1")
        XCTAssertEqual(snapshot.persistedDeliveryContracts[0].scope, .privateProject)
        XCTAssertEqual(snapshot.persistedDeliveryContracts[0].exclude, ["**/*.md"])
        XCTAssertEqual(snapshot.persistedDeliveryContracts[0].source, "smartflow")
        XCTAssertEqual(snapshot.persistedDeliveryContracts[0].hitCount, 5)
    }

    // MARK: - 2. ClientIPCMessage & PulseStore Encoding

    @MainActor
    func testClientIPCAndPulseStoreEncodeCodeAndContractMessages() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-code-contract-test-\(UUID().uuidString).sock")
        let recorder = JsonLineRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )

        store.upsertCodeRule(
            scope: .privateProject,
            cwd: "/Users/dev/agentBuild",
            ruleId: "cr-custom-1",
            files: ["src/domain/**/*.ts"],
            exclude: ["**/*.test.ts"],
            forbidPattern: #"node:fs"#,
            protectPath: false,
            ignoreCommentLines: true,
            severity: "red",
            reason: "禁止领域层引入 node:fs",
            fixHint: "通过 Port 注入",
            enabled: true
        )
        let codeUpsertObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(codeUpsertObj["type"] as? String, "policy_code_rule_upsert")
        XCTAssertEqual(codeUpsertObj["scope"] as? String, "private_project")
        XCTAssertEqual(codeUpsertObj["cwd"] as? String, "/Users/dev/agentBuild")
        XCTAssertEqual(codeUpsertObj["ruleId"] as? String, "cr-custom-1")
        XCTAssertEqual(codeUpsertObj["files"] as? [String], ["src/domain/**/*.ts"])
        XCTAssertEqual(codeUpsertObj["exclude"] as? [String], ["**/*.test.ts"])
        XCTAssertEqual(codeUpsertObj["forbidPattern"] as? String, #"node:fs"#)
        XCTAssertEqual(codeUpsertObj["protectPath"] as? Bool, false)
        XCTAssertEqual(codeUpsertObj["ignoreCommentLines"] as? Bool, true)
        XCTAssertEqual(codeUpsertObj["severity"] as? String, "red")
        XCTAssertEqual(codeUpsertObj["reason"] as? String, "禁止领域层引入 node:fs")
        XCTAssertEqual(codeUpsertObj["fixHint"] as? String, "通过 Port 注入")
        XCTAssertEqual(codeUpsertObj["enabled"] as? Bool, true)

        store.deleteCodeRule(
            filePath: "/Users/dev/.agentpulse/rules.json",
            ruleId: "cr-custom-1"
        )
        let codeDeleteObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(codeDeleteObj["type"] as? String, "policy_code_rule_delete")
        XCTAssertEqual(codeDeleteObj["filePath"] as? String, "/Users/dev/.agentpulse/rules.json")
        XCTAssertEqual(codeDeleteObj["ruleId"] as? String, "cr-custom-1")

        store.upsertDeliveryContract(
            scope: .global,
            cwd: nil,
            ruleId: "dc-custom-1",
            whenModified: ["macos/Sources/**/*.swift"],
            exclude: [],
            requireVerify: [#"swift\s+test"#],
            label: "Swift 协议单测",
            verifyHint: "swift test --package-path macos",
            enabled: false
        )
        let contractUpsertObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(contractUpsertObj["type"] as? String, "policy_delivery_contract_upsert")
        XCTAssertEqual(contractUpsertObj["scope"] as? String, "global")
        XCTAssertNil(contractUpsertObj["cwd"])
        XCTAssertEqual(contractUpsertObj["ruleId"] as? String, "dc-custom-1")
        XCTAssertEqual(contractUpsertObj["whenModified"] as? [String], ["macos/Sources/**/*.swift"])
        XCTAssertNil(contractUpsertObj["exclude"])
        XCTAssertEqual(contractUpsertObj["requireVerify"] as? [String], [#"swift\s+test"#])
        XCTAssertEqual(contractUpsertObj["label"] as? String, "Swift 协议单测")
        XCTAssertEqual(contractUpsertObj["verifyHint"] as? String, "swift test --package-path macos")
        XCTAssertEqual(contractUpsertObj["enabled"] as? Bool, false)

        store.deleteDeliveryContract(
            filePath: "/Users/dev/.agentpulse/rules.json",
            ruleId: "dc-custom-1"
        )
        let contractDeleteObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(contractDeleteObj["type"] as? String, "policy_delivery_contract_delete")
        XCTAssertEqual(contractDeleteObj["filePath"] as? String, "/Users/dev/.agentpulse/rules.json")
        XCTAssertEqual(contractDeleteObj["ruleId"] as? String, "dc-custom-1")
    }

    // MARK: - 3. CodeAndContractPolicyValidator

    func testParsePatternsSplitsTrimsAndDeduplicates() {
        let raw = "  src/domain/** , **/*.ts，\n  **/*.java\n  src/domain/** ,  "
        let parsed = CodeAndContractPolicyValidator.parsePatterns(raw)
        XCTAssertEqual(parsed, ["src/domain/**", "**/*.ts", "**/*.java"])
        XCTAssertEqual(CodeAndContractPolicyValidator.parsePatterns("  \n , ， "), [])
    }

    func testValidateRegexAndSandboxMatch() {
        let valid = CodeAndContractPolicyValidator.validateRegex(#"import\s+.*node:fs"#)
        XCTAssertTrue(valid.isValid)
        XCTAssertNil(valid.errorMessage)

        let empty = CodeAndContractPolicyValidator.validateRegex("   ")
        XCTAssertFalse(empty.isValid)
        XCTAssertNil(empty.errorMessage)

        let invalid = CodeAndContractPolicyValidator.validateRegex("[unclosed(")
        XCTAssertFalse(invalid.isValid)
        XCTAssertNotNil(invalid.errorMessage)

        XCTAssertEqual(
            CodeAndContractPolicyValidator.testForbidPattern(#"node:fs"#, sampleLine: "import fs from 'node:fs'"),
            true
        )
        XCTAssertEqual(
            CodeAndContractPolicyValidator.testForbidPattern(#"node:fs"#, sampleLine: "import path from 'node:path'"),
            false
        )
        XCTAssertNil(CodeAndContractPolicyValidator.testForbidPattern("[unclosed(", sampleLine: "foo"))
        XCTAssertNil(CodeAndContractPolicyValidator.testForbidPattern("node:fs", sampleLine: "   "))
    }

    func testDeriveVerifyPatternsFromCommandHint() throws {
        let patterns = CodeAndContractPolicyValidator.deriveVerifyPatterns(
            from: "npm run typecheck && npx vitest run; swift test --package-path macos --filter Foo"
        )
        XCTAssertEqual(patterns.count, 3)

        let typecheckRegex = try NSRegularExpression(pattern: patterns[0])
        XCTAssertNotNil(
            typecheckRegex.firstMatch(
                in: "npm run typecheck",
                range: NSRange(location: 0, length: "npm run typecheck".utf16.count)
            )
        )

        let vitestRegex = try NSRegularExpression(pattern: patterns[1])
        XCTAssertNotNil(
            vitestRegex.firstMatch(
                in: "npx vitest run tests/domain/foo.test.ts",
                range: NSRange(location: 0, length: "npx vitest run tests/domain/foo.test.ts".utf16.count)
            )
        )
        XCTAssertNotNil(
            vitestRegex.firstMatch(
                in: "vitest run",
                range: NSRange(location: 0, length: "vitest run".utf16.count)
            )
        )

        let swiftRegex = try NSRegularExpression(pattern: patterns[2])
        XCTAssertNotNil(
            swiftRegex.firstMatch(
                in: "swift test --package-path macos",
                range: NSRange(location: 0, length: "swift test --package-path macos".utf16.count)
            )
        )
    }

    // MARK: - 4. SettingsNavigationModel Handoff & Mutual Exclusion

    @MainActor
    func testSettingsNavigationCodeAndContractHandoffsAreMutuallyExclusiveAndOneShot() {
        let nav = SettingsNavigationModel(initialTab: .savingsAndCleanup)

        let codeDraft = CodeRulePrefillDraft(
            scope: .privateProject,
            cwd: "/Users/dev/agentBuild",
            files: ["src/domain/**"],
            forbidPattern: "node:fs",
            reason: "禁止领域层引用 node:fs"
        )
        nav.openCodeRuleDraft(codeDraft)
        XCTAssertEqual(nav.selectedTab, .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .customRules)
        XCTAssertEqual(nav.scrollTargetId, "vigil-add-code-rule-form")
        XCTAssertEqual(nav.pendingCodeRuleDraft, codeDraft)
        XCTAssertNil(nav.pendingPolicyRuleDraft)
        XCTAssertNil(nav.pendingInspectCodeRuleId)
        XCTAssertNil(nav.pendingDeliveryContractDraft)
        XCTAssertNil(nav.pendingInspectDeliveryContractId)

        let nonceAfterCodeDraft = nav.policyRuleHandoffNonce
        XCTAssertGreaterThan(nonceAfterCodeDraft, 0)
        XCTAssertEqual(nav.consumePendingCodeRuleDraft(), codeDraft)
        XCTAssertNil(nav.consumePendingCodeRuleDraft())

        nav.openPersistedCodeRule("cr-existing-1")
        XCTAssertEqual(nav.selectedTab, .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .customRules)
        XCTAssertEqual(nav.scrollTargetId, "policy-code-rule-cr-existing-1")
        XCTAssertNil(nav.pendingCodeRuleDraft)
        XCTAssertEqual(nav.policyRuleHandoffNonce, nonceAfterCodeDraft + 1)
        XCTAssertEqual(nav.consumePendingInspectCodeRuleId(), "cr-existing-1")
        XCTAssertNil(nav.consumePendingInspectCodeRuleId())

        let contractDraft = DeliveryContractPrefillDraft(
            scope: .global,
            whenModified: ["macos/Sources/**/*.swift"],
            requireVerify: [#"swift\s+test"#],
            label: "Swift 单测必检",
            verifyHint: "swift test --package-path macos"
        )
        nav.openDeliveryContractDraft(contractDraft)
        XCTAssertEqual(nav.selectedTab, .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .customRules)
        XCTAssertEqual(nav.scrollTargetId, "vigil-add-delivery-contract-form")
        XCTAssertNil(nav.pendingInspectCodeRuleId)
        XCTAssertEqual(nav.pendingDeliveryContractDraft, contractDraft)
        XCTAssertEqual(nav.consumePendingDeliveryContractDraft(), contractDraft)
        XCTAssertNil(nav.consumePendingDeliveryContractDraft())

        nav.openPersistedDeliveryContract("dc-existing-1")
        XCTAssertEqual(nav.selectedTab, .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .customRules)
        XCTAssertEqual(nav.scrollTargetId, "policy-delivery-contract-dc-existing-1")
        XCTAssertNil(nav.pendingDeliveryContractDraft)
        XCTAssertEqual(nav.consumePendingInspectDeliveryContractId(), "dc-existing-1")
        XCTAssertNil(nav.consumePendingInspectDeliveryContractId())
    }

    // MARK: - 5. Dark Mode NSHostingView Offscreen Rendering

    @MainActor
    func testRulesAndAuditAndCodeContractSectionsRenderInDarkModeWithPositiveHeight() throws {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-code-contract-ui-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        store.handle(.approvalAuditUpdate(
            audit: ApprovalAuditSnapshot(
                records: [],
                activeRules: [],
                persistedRules: [
                    PersistedCommandGuardSummary(
                        id: "cmd-1",
                        scope: .global,
                        filePath: "/Users/dev/.agentpulse/rules.json",
                        pattern: #"\bgit\s+push\s+--force"#,
                        action: "deny",
                        reason: "禁止强制推送",
                        enabled: true,
                        hitCount: 1
                    ),
                ],
                persistedCodeRules: [
                    PersistedCodeRuleSummary(
                        id: "cr-user-1",
                        scope: .privateProject,
                        filePath: "/Users/dev/.vigil/projects/p1/rules.json",
                        projectName: "agentBuild",
                        cwd: "/Users/dev/agentBuild",
                        files: ["src/domain/**/*.ts"],
                        exclude: ["**/*.test.ts"],
                        forbidPattern: #"node:fs"#,
                        protectPath: false,
                        ignoreCommentLines: true,
                        severity: "red",
                        reason: "领域层禁止直接调用 `node:fs`",
                        fixHint: "请通过 Ports 抽象层注入文件能力",
                        enabled: true,
                        source: "smartflow",
                        hitCount: 3
                    ),
                    PersistedCodeRuleSummary(
                        id: "cr-repo-1",
                        scope: .repo,
                        filePath: "/Users/dev/agentBuild/.agentpulse/rules.json",
                        projectName: "agentBuild",
                        cwd: "/Users/dev/agentBuild",
                        files: ["src/domain/types.ts"],
                        protectPath: true,
                        severity: "amber",
                        reason: "核心类型定义变更需谨慎",
                        enabled: true,
                        hitCount: 0
                    ),
                ],
                persistedDeliveryContracts: [
                    PersistedDeliveryContractSummary(
                        id: "dc-user-1",
                        scope: .global,
                        filePath: "/Users/dev/.agentpulse/rules.json",
                        whenModified: ["macos/Sources/**/*.swift"],
                        exclude: ["**/*.md"],
                        requireVerify: [#"swift\s+test"#],
                        label: "Swift 协议与 UI 单测",
                        verifyHint: "swift test --package-path macos",
                        enabled: true,
                        source: "smartflow",
                        hitCount: 4
                    ),
                    PersistedDeliveryContractSummary(
                        id: "dc-repo-1",
                        scope: .repo,
                        filePath: "/Users/dev/agentBuild/.agentpulse/rules.json",
                        projectName: "agentBuild",
                        cwd: "/Users/dev/agentBuild",
                        whenModified: ["src/**/*.ts"],
                        requireVerify: [#"npm\s+run\s+typecheck"#],
                        label: "TypeScript 严格检查",
                        verifyHint: "npm run typecheck",
                        enabled: true,
                        hitCount: 0
                    ),
                ],
                globalPolicyPath: "/Users/dev/.agentpulse/rules.json",
                ts: 1_759_260_500_000
            ),
            lastRuleNotice: nil,
            ts: 1_759_260_500_000
        ))

        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        let monitor = AccessibilityTrustMonitor()
        let projects = [KnownProjectOption(cwd: "/Users/dev/agentBuild", name: "agentBuild")]

        let rulesViewSize = renderWithNSHostingView(
            RulesAndAuditView(
                store: store,
                navigation: nav,
                accessibilityMonitor: monitor,
                initialSubtab: .customRules
            )
            .padding(24)
        )
        XCTAssertGreaterThan(rulesViewSize.height, 0)

        let codeSectionSize = renderWithNSHostingView(
            CodeRulesManagementSection(
                store: store,
                knownProjects: projects,
                defaultProjectCwd: "/Users/dev/agentBuild",
                pendingDraft: .constant(
                    CodeRulePrefillDraft(
                        scope: .privateProject,
                        cwd: "/Users/dev/agentBuild",
                        files: ["src/domain/**"],
                        forbidPattern: "node:fs",
                        reason: "禁止领域层引入 node:fs"
                    )
                ),
                pendingInspectRuleId: .constant("cr-user-1"),
                onPickProjectFolder: { _, _ in }
            )
            .padding(24)
        )
        XCTAssertGreaterThan(codeSectionSize.height, 0)

        let contractSectionSize = renderWithNSHostingView(
            DeliveryContractsManagementSection(
                store: store,
                knownProjects: projects,
                defaultProjectCwd: "/Users/dev/agentBuild",
                pendingDraft: .constant(
                    DeliveryContractPrefillDraft(
                        scope: .global,
                        whenModified: ["src/**/*.ts"],
                        requireVerify: [#"npm\s+run\s+typecheck"#],
                        label: "TS 类型校验",
                        verifyHint: "npm run typecheck"
                    )
                ),
                pendingInspectRuleId: .constant("dc-user-1"),
                onPickProjectFolder: { _, _ in }
            )
            .padding(24)
        )
        XCTAssertGreaterThan(contractSectionSize.height, 0)
    }

    func testUnifiedRuleScopePickerTriggerLabelsAndGlobalSearchMatching() {
        let projects = [
            KnownProjectOption(cwd: "/Users/dev/work/agentBuild", name: "agentBuild"),
            KnownProjectOption(cwd: "/Users/dev/work/glance", name: "glance"),
        ]

        XCTAssertEqual(
            VigilDarkRuleScopePicker.triggerLabel(
                isGlobal: true,
                selectedCwd: "/Users/dev/work/agentBuild",
                knownProjects: projects
            ),
            "全局（所有项目）"
        )
        XCTAssertEqual(
            VigilDarkRuleScopePicker.triggerLabel(
                isGlobal: false,
                selectedCwd: "/Users/dev/work/agentBuild",
                knownProjects: projects
            ),
            "仅 agentBuild"
        )
        XCTAssertEqual(
            VigilDarkRuleScopePicker.triggerLabel(
                isGlobal: false,
                selectedCwd: "/Users/dev/custom/my-repo",
                knownProjects: projects
            ),
            "仅 my-repo"
        )
        XCTAssertEqual(
            VigilDarkRuleScopePicker.triggerLabel(
                isGlobal: false,
                selectedCwd: nil,
                knownProjects: projects
            ),
            "选择指定项目…"
        )

        XCTAssertTrue(VigilDarkRuleScopePicker.matchesGlobalQuery(""))
        XCTAssertTrue(VigilDarkRuleScopePicker.matchesGlobalQuery("全局"))
        XCTAssertTrue(VigilDarkRuleScopePicker.matchesGlobalQuery("所有项目"))
        XCTAssertTrue(VigilDarkRuleScopePicker.matchesGlobalQuery("GLOBAL"))
        XCTAssertFalse(VigilDarkRuleScopePicker.matchesGlobalQuery("agentBuild"))
    }
}
