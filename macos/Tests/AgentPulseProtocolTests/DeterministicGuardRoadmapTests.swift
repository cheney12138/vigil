import Foundation
import XCTest

@testable import AgentPulseNotch

final class DeterministicGuardRoadmapTests: XCTestCase {
    // MARK: - Backward-compatible Decoding

    func testPersistedCodeRuleDecodesLegacyAndV2Payloads() throws {
        let legacyJSON = """
        {
          "id": "rule-legacy",
          "scope": "global",
          "filePath": "/tmp/rules.json",
          "files": ["src/**"],
          "exclude": [],
          "forbidPattern": "console\\\\.log",
          "protectPath": false,
          "ignoreCommentLines": true,
          "severity": "red",
          "reason": "禁止控制台日志",
          "enabled": true,
          "hitCount": 2
        }
        """
        let legacy = try JSONDecoder().decode(PersistedCodeRuleSummary.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacy.forbidImportsFrom)
        XCTAssertNil(legacy.commentPolicy)
        XCTAssertTrue(legacy.normalizedForbidImportsFrom.isEmpty)

        let v2JSON = """
        {
          "id": "rule-v2",
          "scope": "private_project",
          "filePath": "/tmp/.agentpulse/rules.json",
          "cwd": "/tmp/repo",
          "files": ["src/domain/**"],
          "exclude": ["**/*.test.ts"],
          "forbidImportsFrom": ["src/adapters/**", "node:fs"],
          "commentPolicy": {
            "mode": "structured_only",
            "allowUrls": true,
            "allowIssueRefs": true,
            "issueRefPattern": "TRA-\\\\d+",
            "allowLanguageDocLinks": true,
            "allowDocstrings": false,
            "scope": "added_lines_only"
          },
          "protectPath": false,
          "ignoreCommentLines": true,
          "severity": "amber",
          "reason": "架构边界与注释规范",
          "enabled": true,
          "hitCount": 0
        }
        """
        let v2 = try JSONDecoder().decode(PersistedCodeRuleSummary.self, from: Data(v2JSON.utf8))
        XCTAssertEqual(v2.normalizedForbidImportsFrom, ["src/adapters/**", "node:fs"])
        XCTAssertEqual(v2.commentPolicy?.mode, "structured_only")
        XCTAssertEqual(v2.commentPolicy?.allowUrls, true)
        XCTAssertEqual(v2.commentPolicy?.allowLanguageDocLinks, true)
        XCTAssertEqual(v2.commentPolicy?.allowDocstrings, false)
        XCTAssertEqual(v2.commentPolicy?.scope, "added_lines_only")
        XCTAssertEqual(v2.commentPolicy?.isActive, true)
    }

    func testSilentRiskDisplayLabelsHandleNewAndUnknownCodes() throws {
        let mdRisk = try JSONDecoder().decode(
            SilentRiskFinding.self,
            from: Data("""
            {"code":"unsolicited_markdown_added","severity":"medium","filePath":"FIX_SUMMARY.md","label":"","detail":"新建了说明文档"}
            """.utf8)
        )
        XCTAssertTrue(mdRisk.isUnsolicitedMarkdown)
        XCTAssertEqual(mdRisk.displayLabel, "未请求文档")

        let bloatRisk = try JSONDecoder().decode(
            SilentRiskFinding.self,
            from: Data("""
            {"code":"instruction_bloat_edit","severity":"medium","filePath":"AGENTS.md","label":"","detail":"净增 20 行"}
            """.utf8)
        )
        XCTAssertTrue(bloatRisk.isInstructionBloatEdit)
        XCTAssertEqual(bloatRisk.displayLabel, "常驻规则膨胀")

        let futureRisk = try JSONDecoder().decode(
            SilentRiskFinding.self,
            from: Data("""
            {"code":"future_unknown_signal","severity":"medium","filePath":"foo.ts","label":"","detail":"未来信号"}
            """.utf8)
        )
        XCTAssertEqual(futureRisk.displayLabel, "future_unknown_signal")
    }

    func testContextAblationDeadReferencesDecodeAndFilter() throws {
        let legacySnapshot = try JSONDecoder().decode(
            ContextAblationSnapshot.self,
            from: Data("""
            {"scannedAt":100,"windowDays":30,"scannedSessionsCount":5,"totalAssets":1,"totalAlwaysInPromptTokens":120,"zombieCount":0,"zombieEstimatedTokens":0,"mechanicalCandidateCount":0,"archivedCount":0,"items":[],"ablationPrompt":""}
            """.utf8)
        )
        XCTAssertNil(legacySnapshot.deadRefCount)
        XCTAssertEqual(legacySnapshot.resolvedDeadRefCount, 0)

        let deadRef = DeadContextReference(
            kind: "file_path",
            rawText: "src/old/deleted.ts",
            line: 14,
            reason: "文件已不存在"
        )
        let itemWithDeadRef = ContextAssetAuditItem(
            id: "asset-1",
            name: "AGENTS.md",
            path: "/tmp/repo/AGENTS.md",
            kind: .instructionDoc,
            scope: .project,
            hostSource: "codex",
            deadReferences: [deadRef]
        )
        let healthyItem = ContextAssetAuditItem(
            id: "asset-2",
            name: "SKILL.md",
            path: "/tmp/repo/SKILL.md",
            kind: .skill,
            scope: .project,
            hostSource: "claude"
        )
        let snapshot = ContextAblationSnapshot(items: [itemWithDeadRef, healthyItem])
        XCTAssertEqual(snapshot.resolvedDeadRefCount, 1)

        let counts = ContextAblationView.computeFilterCounts(in: [itemWithDeadRef, healthyItem])
        XCTAssertEqual(counts[.deadRef], 1)

        let filtered = ContextAblationView.filterItems([itemWithDeadRef, healthyItem], filter: .deadRef)
        XCTAssertEqual(filtered.map(\.id), ["asset-1"])

        let zeroCounts = ContextAblationView.computeFilterCounts(in: [healthyItem])
        XCTAssertEqual(zeroCounts[.deadRef], 0)
        XCTAssertTrue(
            ContextAblationView.visibleFilterOptions.contains(.deadRef),
            "失效引用筛选药丸在数量为 0 时仍应常驻显示"
        )
        XCTAssertEqual(ContextAblationView.visibleFilterOptions, ContextAblationFilter.allCases)

        let deadRefEmptyCopy = ContextAblationView.emptyFilteredCopy(for: .deadRef)
        XCTAssertEqual(deadRefEmptyCopy.icon, "checkmark.circle")
        XCTAssertEqual(deadRefEmptyCopy.title, "未发现失效的路径或脚本引用")
        XCTAssertEqual(deadRefEmptyCopy.subtitle, "当前规则与 Skill 中的路径和命令引用均有效")

        let zombieEmptyCopy = ContextAblationView.emptyFilteredCopy(for: .zombie)
        XCTAssertEqual(zombieEmptyCopy.icon, "tray")
        XCTAssertEqual(zombieEmptyCopy.title, "当前筛选「长期未用」下暂无配置文件")
        XCTAssertNil(zombieEmptyCopy.subtitle)
    }

    func testWaveSteeringCapabilitiesAndIpcEncodings() throws {
        let legacyCaps = try JSONDecoder().decode(
            WaveSteeringCapabilities.self,
            from: Data("""
            {"canSoftInject":true,"canHardBrake":true}
            """.utf8)
        )
        XCTAssertNil(legacyCaps.canStopAutoBlock)
        XCTAssertNil(legacyCaps.preferredDeliveryAction)

        let v2Caps = try JSONDecoder().decode(
            WaveSteeringCapabilities.self,
            from: Data("""
            {"canSoftInject":true,"canHardBrake":true,"canStopAutoBlock":true,"preferredDeliveryAction":"soft_inject"}
            """.utf8)
        )
        XCTAssertEqual(v2Caps.canStopAutoBlock, true)
        XCTAssertEqual(v2Caps.preferredDeliveryAction, "soft_inject")

        let guardMsg = IpcClientMessage.runtimeGuardrailConfig(
            enabled: true,
            immuneRuleModes: ImmuneRuleModeMapDTO.default.toWireDictionary(),
            steeringAutonomyMode: SteeringAutonomyMode.autopilot.rawValue
        )
        let guardObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(guardMsg)) as? [String: Any]
        XCTAssertEqual(guardObj?["steeringAutonomyMode"] as? String, "autopilot")
        let wireModes = guardObj?["immuneRuleModes"] as? [String: String]
        XCTAssertEqual(wireModes?["shadow_code_redline_stop"], "shadow")

        let steerMsg = IpcClientMessage.headlessSteerEnqueue(
            requestId: "req-1",
            cwd: "/tmp/repo",
            sessionId: "sess-1",
            mode: .hardBrake,
            message: "stop",
            terminateStalledProcess: true
        )
        let steerObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(steerMsg)) as? [String: Any]
        XCTAssertEqual(steerObj?["terminateStalledProcess"] as? Bool, true)

        let upsertMsg = IpcClientMessage.policyCodeRuleUpsert(
            scope: "private_project",
            cwd: "/tmp/repo",
            ruleId: nil,
            files: ["src/domain/**"],
            exclude: nil,
            forbidPattern: nil,
            forbidImportsFrom: ["node:fs"],
            commentPolicy: .urlsOnly,
            protectPath: false,
            ignoreCommentLines: true,
            severity: "red",
            reason: "边界与注释",
            fixHint: nil,
            enabled: true,
            excludeProjects: nil
        )
        let upsertObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(upsertMsg)) as? [String: Any]
        XCTAssertEqual(upsertObj?["forbidImportsFrom"] as? [String], ["node:fs"])
        let cpObj = upsertObj?["commentPolicy"] as? [String: Any]
        XCTAssertEqual(cpObj?["mode"] as? String, "structured_only")
        XCTAssertEqual(cpObj?["allowUrls"] as? Bool, true)
    }

    // MARK: - Presets, Draft Builders & Autonomy Mode

    func testCommentPolicyPresetsAndBoundaryPresets() {
        XCTAssertEqual(CommentPolicyPresetOption.infer(from: nil), .off)
        XCTAssertEqual(CommentPolicyPresetOption.infer(from: .off), .off)
        XCTAssertEqual(CommentPolicyPresetOption.infer(from: .urlsOnly), .urlsOnly)
        XCTAssertEqual(CommentPolicyPresetOption.infer(from: .docLinksAndUrls), .docLinksAndUrls)

        let custom = CommentPolicyConfig(
            mode: "structured_only",
            allowUrls: true,
            allowIssueRefs: false,
            allowLanguageDocLinks: true,
            allowDocstrings: true,
            scope: "added_lines_only"
        )
        XCTAssertEqual(CommentPolicyPresetOption.infer(from: custom), .custom)
        XCTAssertEqual(CodeRuleBoundaryPreset.builtIn.count, 3)
    }

    func testIncidentRuleDraftBuildersDefaultToPrivateProject() {
        let finding = SilentRiskFinding(
            code: "unsolicited_markdown_added",
            severity: "medium",
            filePath: "NOTES.md",
            label: "未请求文档",
            detail: "未请求的新建文档"
        )
        let draft = IncidentRuleDraftBuilder.fromSilentRiskFinding(finding, cwd: "/tmp/repo")
        XCTAssertEqual(draft.scope, .privateProject)
        XCTAssertEqual(draft.cwd, "/tmp/repo")
        XCTAssertTrue(draft.protectPath)
        XCTAssertEqual(draft.files, ["NOTES.md"])
    }

    @MainActor
    func testSteeringAutonomyModeUpdatesRuleModes() {
        let suiteName = "DeterministicGuardRoadmapTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = PulseStore(userDefaults: defaults)

        XCTAssertEqual(store.steeringAutonomyMode, .assist)
        store.setSteeringAutonomyMode(.autopilot)
        XCTAssertEqual(store.steeringAutonomyMode, .autopilot)
        XCTAssertEqual(store.immuneRuleModes.shadowUnverifiedStop, .softBlock)
        XCTAssertEqual(store.immuneRuleModes.shadowChecklistIncomplete, .softBlock)
        XCTAssertEqual(store.immuneRuleModes.shadowCodeRedlineStop, .softBlock)

        store.setSteeringAutonomyMode(.observe)
        XCTAssertEqual(store.steeringAutonomyMode, .observe)
        XCTAssertEqual(store.immuneRuleModes.shadowUnverifiedStop, .shadow)
        XCTAssertEqual(store.immuneRuleModes.shadowCodeRedlineStop, .shadow)
    }

    @MainActor
    func testDeliveryActionRoutingHonorsSoftInjectAndCopyFallback() {
        let labelSoft = WaveCard.resolveFollowUpActionLabel(
            receipt: nil,
            silentRisk: nil,
            policyViolations: nil,
            useExternalRework: false,
            useSoftInject: true
        )
        XCTAssertEqual(labelSoft, "静默修复")

        let labelCopy = WaveCard.resolveFollowUpActionLabel(
            receipt: nil,
            silentRisk: nil,
            policyViolations: nil,
            useExternalRework: false,
            useSoftInject: false
        )
        XCTAssertEqual(labelCopy, "复制追问")
    }
}
