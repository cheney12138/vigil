import Foundation
import XCTest

@testable import AgentPulseNotch

final class PolicyExcludeProjectsProtocolTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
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

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "PolicyExcludeProjectsProtocolTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func encodeToJsonObject<T: Encodable>(_ value: T) throws -> [String: Any] {
        let data = try JSONEncoder().encode(value)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func decodeJsonObject(_ raw: String) throws -> [String: Any] {
        let data = try XCTUnwrap(raw.data(using: .utf8))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    // MARK: - 1. Persisted Rule Summaries Decode & Encode

    func testPersistedCommandGuardSummaryExcludeProjectsRoundTrip() throws {
        let withExclusionsJson = """
        {
          "id": "cmd-rule-1",
          "scope": "global",
          "filePath": "/Users/dev/.agentpulse/rules.json",
          "pattern": "git\\\\s+push",
          "action": "confirm",
          "reason": "推送前确认",
          "enabled": true,
          "hitCount": 3,
          "excludeProjects": [" /Users/dev/agentBuild ", "", "   ", "/Users/dev/glance"]
        }
        """.data(using: .utf8)!
        let decodedWith = try JSONDecoder().decode(PersistedCommandGuardSummary.self, from: withExclusionsJson)
        XCTAssertEqual(decodedWith.excludeProjects, [" /Users/dev/agentBuild ", "", "   ", "/Users/dev/glance"])
        XCTAssertEqual(decodedWith.normalizedExcludeProjects, ["/Users/dev/agentBuild", "/Users/dev/glance"])

        let encodedWith = try encodeToJsonObject(decodedWith)
        XCTAssertEqual(
            encodedWith["excludeProjects"] as? [String],
            [" /Users/dev/agentBuild ", "", "   ", "/Users/dev/glance"]
        )

        let withoutExclusionsJson = """
        {
          "id": "cmd-rule-2",
          "scope": "global",
          "filePath": "/Users/dev/.agentpulse/rules.json",
          "pattern": "rm\\\\s+-rf",
          "action": "deny",
          "reason": "禁止强制删除",
          "enabled": true,
          "hitCount": 0
        }
        """.data(using: .utf8)!
        let decodedWithout = try JSONDecoder().decode(PersistedCommandGuardSummary.self, from: withoutExclusionsJson)
        XCTAssertNil(decodedWithout.excludeProjects)
        XCTAssertEqual(decodedWithout.normalizedExcludeProjects, [])

        let encodedWithout = try encodeToJsonObject(decodedWithout)
        XCTAssertFalse(encodedWithout.keys.contains("excludeProjects"))

        let emptyExclusionsJson = """
        {
          "id": "cmd-rule-3",
          "scope": "global",
          "filePath": "/Users/dev/.agentpulse/rules.json",
          "pattern": "git\\\\s+clean",
          "action": "confirm",
          "reason": "清理前确认",
          "enabled": true,
          "hitCount": 1,
          "excludeProjects": []
        }
        """.data(using: .utf8)!
        let decodedEmpty = try JSONDecoder().decode(PersistedCommandGuardSummary.self, from: emptyExclusionsJson)
        XCTAssertEqual(decodedEmpty.excludeProjects, [])
        XCTAssertEqual(decodedEmpty.normalizedExcludeProjects, [])

        let encodedEmpty = try encodeToJsonObject(decodedEmpty)
        XCTAssertTrue(encodedEmpty.keys.contains("excludeProjects"))
        XCTAssertEqual(encodedEmpty["excludeProjects"] as? [String], [])
    }

    func testPersistedCodeRuleSummaryExcludeProjectsRoundTrip() throws {
        let withExclusionsJson = """
        {
          "id": "code-rule-1",
          "scope": "global",
          "filePath": "/Users/dev/.agentpulse/rules.json",
          "files": ["src/**/*.ts"],
          "exclude": ["**/*.test.ts"],
          "forbidPattern": "any",
          "protectPath": false,
          "ignoreCommentLines": true,
          "severity": "red",
          "reason": "禁止使用 any",
          "enabled": true,
          "hitCount": 2,
          "excludeProjects": ["/Users/dev/agentBuild"]
        }
        """.data(using: .utf8)!
        let decodedWith = try JSONDecoder().decode(PersistedCodeRuleSummary.self, from: withExclusionsJson)
        XCTAssertEqual(decodedWith.excludeProjects, ["/Users/dev/agentBuild"])
        XCTAssertEqual(decodedWith.normalizedExcludeProjects, ["/Users/dev/agentBuild"])
        XCTAssertEqual(decodedWith.exclude, ["**/*.test.ts"])

        let encodedWith = try encodeToJsonObject(decodedWith)
        XCTAssertEqual(encodedWith["excludeProjects"] as? [String], ["/Users/dev/agentBuild"])

        let withoutExclusionsJson = """
        {
          "id": "code-rule-2",
          "scope": "global",
          "filePath": "/Users/dev/.agentpulse/rules.json",
          "files": ["src/domain/**"],
          "exclude": [],
          "protectPath": true,
          "ignoreCommentLines": true,
          "severity": "amber",
          "reason": "保护内核目录",
          "enabled": true,
          "hitCount": 0
        }
        """.data(using: .utf8)!
        let decodedWithout = try JSONDecoder().decode(PersistedCodeRuleSummary.self, from: withoutExclusionsJson)
        XCTAssertNil(decodedWithout.excludeProjects)
        XCTAssertEqual(decodedWithout.normalizedExcludeProjects, [])

        let encodedWithout = try encodeToJsonObject(decodedWithout)
        XCTAssertFalse(encodedWithout.keys.contains("excludeProjects"))

        let defaultInit = PersistedCodeRuleSummary(id: "code-rule-3", excludeProjects: [])
        let encodedEmpty = try encodeToJsonObject(defaultInit)
        XCTAssertTrue(encodedEmpty.keys.contains("excludeProjects"))
        XCTAssertEqual(encodedEmpty["excludeProjects"] as? [String], [])
    }

    func testPersistedDeliveryContractSummaryExcludeProjectsRoundTrip() throws {
        let withExclusionsJson = """
        {
          "id": "contract-1",
          "scope": "global",
          "filePath": "/Users/dev/.agentpulse/rules.json",
          "whenModified": ["src/**"],
          "exclude": ["**/*.md"],
          "requireVerify": ["npm test"],
          "label": "提交前单测",
          "verifyHint": "运行 npm test",
          "enabled": true,
          "hitCount": 4,
          "excludeProjects": ["/Users/dev/agentBuild", "  /Users/dev/glance  "]
        }
        """.data(using: .utf8)!
        let decodedWith = try JSONDecoder().decode(PersistedDeliveryContractSummary.self, from: withExclusionsJson)
        XCTAssertEqual(decodedWith.excludeProjects, ["/Users/dev/agentBuild", "  /Users/dev/glance  "])
        XCTAssertEqual(decodedWith.normalizedExcludeProjects, ["/Users/dev/agentBuild", "/Users/dev/glance"])
        XCTAssertEqual(decodedWith.exclude, ["**/*.md"])

        let encodedWith = try encodeToJsonObject(decodedWith)
        XCTAssertEqual(
            encodedWith["excludeProjects"] as? [String],
            ["/Users/dev/agentBuild", "  /Users/dev/glance  "]
        )

        let withoutExclusionsJson = """
        {
          "id": "contract-2",
          "scope": "global",
          "filePath": "/Users/dev/.agentpulse/rules.json",
          "whenModified": ["macos/**"],
          "exclude": [],
          "requireVerify": ["swift test"],
          "label": "Swift 测试",
          "verifyHint": "运行 swift test",
          "enabled": true,
          "hitCount": 0
        }
        """.data(using: .utf8)!
        let decodedWithout = try JSONDecoder().decode(PersistedDeliveryContractSummary.self, from: withoutExclusionsJson)
        XCTAssertNil(decodedWithout.excludeProjects)
        XCTAssertEqual(decodedWithout.normalizedExcludeProjects, [])

        let encodedWithout = try encodeToJsonObject(decodedWithout)
        XCTAssertFalse(encodedWithout.keys.contains("excludeProjects"))

        let emptyInit = PersistedDeliveryContractSummary(id: "contract-3", excludeProjects: [])
        let encodedEmpty = try encodeToJsonObject(emptyInit)
        XCTAssertTrue(encodedEmpty.keys.contains("excludeProjects"))
        XCTAssertEqual(encodedEmpty["excludeProjects"] as? [String], [])
    }

    // MARK: - 2. IpcClientMessage Upsert Encoding Semantics

    func testPolicyRuleUpsertExcludeProjectsEncodingSemantics() throws {
        let omitted = try encodeToJsonObject(
            IpcClientMessage.policyRuleUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "cmd-1",
                pattern: #"git\s+push"#,
                action: "confirm",
                reason: "推送前确认",
                enabled: false,
                excludeProjects: nil
            )
        )
        XCTAssertEqual(omitted["type"] as? String, "policy_rule_upsert")
        XCTAssertFalse(omitted.keys.contains("excludeProjects"))

        let cleared = try encodeToJsonObject(
            IpcClientMessage.policyRuleUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "cmd-1",
                pattern: #"git\s+push"#,
                action: "confirm",
                reason: "推送前确认",
                enabled: true,
                excludeProjects: []
            )
        )
        XCTAssertTrue(cleared.keys.contains("excludeProjects"))
        XCTAssertEqual(cleared["excludeProjects"] as? [String], [])

        let populated = try encodeToJsonObject(
            IpcClientMessage.policyRuleUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "cmd-1",
                pattern: #"git\s+push"#,
                action: "confirm",
                reason: "推送前确认",
                enabled: true,
                excludeProjects: ["/Users/dev/agentBuild", "/Users/dev/glance"]
            )
        )
        XCTAssertEqual(
            populated["excludeProjects"] as? [String],
            ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )
    }

    func testPolicyCodeRuleUpsertExcludeProjectsEncodingSemantics() throws {
        let omitted = try encodeToJsonObject(
            IpcClientMessage.policyCodeRuleUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "code-1",
                files: ["src/**/*.ts"],
                exclude: nil,
                forbidPattern: "any",
                protectPath: false,
                ignoreCommentLines: true,
                severity: "red",
                reason: "禁止 any",
                fixHint: nil,
                enabled: true,
                excludeProjects: nil
            )
        )
        XCTAssertEqual(omitted["type"] as? String, "policy_code_rule_upsert")
        XCTAssertFalse(omitted.keys.contains("excludeProjects"))

        let cleared = try encodeToJsonObject(
            IpcClientMessage.policyCodeRuleUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "code-1",
                files: ["src/**/*.ts"],
                exclude: nil,
                forbidPattern: "any",
                protectPath: false,
                ignoreCommentLines: true,
                severity: "red",
                reason: "禁止 any",
                fixHint: nil,
                enabled: true,
                excludeProjects: []
            )
        )
        XCTAssertTrue(cleared.keys.contains("excludeProjects"))
        XCTAssertEqual(cleared["excludeProjects"] as? [String], [])

        let populated = try encodeToJsonObject(
            IpcClientMessage.policyCodeRuleUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "code-1",
                files: ["src/**/*.ts"],
                exclude: ["**/*.test.ts"],
                forbidPattern: "any",
                protectPath: false,
                ignoreCommentLines: true,
                severity: "red",
                reason: "禁止 any",
                fixHint: nil,
                enabled: true,
                excludeProjects: ["/Users/dev/agentBuild", "/Users/dev/glance"]
            )
        )
        XCTAssertEqual(
            populated["excludeProjects"] as? [String],
            ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )
        XCTAssertEqual(populated["exclude"] as? [String], ["**/*.test.ts"])
    }

    func testPolicyDeliveryContractUpsertExcludeProjectsEncodingSemantics() throws {
        let omitted = try encodeToJsonObject(
            IpcClientMessage.policyDeliveryContractUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "contract-1",
                whenModified: ["src/**"],
                exclude: nil,
                requireVerify: ["npm test"],
                label: "提交前单测",
                verifyHint: "运行 npm test",
                enabled: true,
                excludeProjects: nil
            )
        )
        XCTAssertEqual(omitted["type"] as? String, "policy_delivery_contract_upsert")
        XCTAssertFalse(omitted.keys.contains("excludeProjects"))

        let cleared = try encodeToJsonObject(
            IpcClientMessage.policyDeliveryContractUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "contract-1",
                whenModified: ["src/**"],
                exclude: nil,
                requireVerify: ["npm test"],
                label: "提交前单测",
                verifyHint: "运行 npm test",
                enabled: true,
                excludeProjects: []
            )
        )
        XCTAssertTrue(cleared.keys.contains("excludeProjects"))
        XCTAssertEqual(cleared["excludeProjects"] as? [String], [])

        let populated = try encodeToJsonObject(
            IpcClientMessage.policyDeliveryContractUpsert(
                scope: "global",
                cwd: nil,
                ruleId: "contract-1",
                whenModified: ["src/**"],
                exclude: ["**/*.md"],
                requireVerify: ["npm test"],
                label: "提交前单测",
                verifyHint: "运行 npm test",
                enabled: true,
                excludeProjects: ["/Users/dev/agentBuild", "/Users/dev/glance"]
            )
        )
        XCTAssertEqual(
            populated["excludeProjects"] as? [String],
            ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )
        XCTAssertEqual(populated["exclude"] as? [String], ["**/*.md"])
    }

    // MARK: - 3. PulseStore Forwarding Tests

    @MainActor
    func testPulseStoreForwardsExcludeProjectsInUpsertPayloads() throws {
        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-exclude-projects-\(UUID().uuidString).sock")
        let recorder = JsonLineRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )

        // Command guard: omitted vs empty vs populated
        store.upsertPolicyRule(
            scope: .global,
            ruleId: "cmd-1",
            pattern: #"git\s+push"#,
            action: "confirm",
            reason: "推送前确认",
            enabled: false
        )
        let cmdOmitted = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(cmdOmitted["type"] as? String, "policy_rule_upsert")
        XCTAssertFalse(cmdOmitted.keys.contains("excludeProjects"))

        store.upsertPolicyRule(
            scope: .global,
            ruleId: "cmd-1",
            pattern: #"git\s+push"#,
            action: "confirm",
            reason: "推送前确认",
            enabled: true,
            excludeProjects: []
        )
        let cmdCleared = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertTrue(cmdCleared.keys.contains("excludeProjects"))
        XCTAssertEqual(cmdCleared["excludeProjects"] as? [String], [])

        store.upsertPolicyRule(
            scope: .global,
            ruleId: "cmd-1",
            pattern: #"git\s+push"#,
            action: "confirm",
            reason: "推送前确认",
            enabled: true,
            excludeProjects: ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )
        let cmdPopulated = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(
            cmdPopulated["excludeProjects"] as? [String],
            ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )

        // Code rule: omitted vs empty vs populated
        store.upsertCodeRule(
            scope: .global,
            ruleId: "code-1",
            files: ["src/**/*.ts"],
            forbidPattern: "any",
            reason: "禁止 any"
        )
        let codeOmitted = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(codeOmitted["type"] as? String, "policy_code_rule_upsert")
        XCTAssertFalse(codeOmitted.keys.contains("excludeProjects"))

        store.upsertCodeRule(
            scope: .global,
            ruleId: "code-1",
            files: ["src/**/*.ts"],
            forbidPattern: "any",
            reason: "禁止 any",
            excludeProjects: []
        )
        let codeCleared = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertTrue(codeCleared.keys.contains("excludeProjects"))
        XCTAssertEqual(codeCleared["excludeProjects"] as? [String], [])

        store.upsertCodeRule(
            scope: .global,
            ruleId: "code-1",
            files: ["src/**/*.ts"],
            forbidPattern: "any",
            reason: "禁止 any",
            excludeProjects: ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )
        let codePopulated = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(
            codePopulated["excludeProjects"] as? [String],
            ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )

        // Delivery contract: omitted vs empty vs populated
        store.upsertDeliveryContract(
            scope: .global,
            ruleId: "contract-1",
            whenModified: ["src/**"],
            requireVerify: ["npm test"],
            label: "提交前单测",
            verifyHint: "运行 npm test"
        )
        let contractOmitted = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(contractOmitted["type"] as? String, "policy_delivery_contract_upsert")
        XCTAssertFalse(contractOmitted.keys.contains("excludeProjects"))

        store.upsertDeliveryContract(
            scope: .global,
            ruleId: "contract-1",
            whenModified: ["src/**"],
            requireVerify: ["npm test"],
            label: "提交前单测",
            verifyHint: "运行 npm test",
            excludeProjects: []
        )
        let contractCleared = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertTrue(contractCleared.keys.contains("excludeProjects"))
        XCTAssertEqual(contractCleared["excludeProjects"] as? [String], [])

        store.upsertDeliveryContract(
            scope: .global,
            ruleId: "contract-1",
            whenModified: ["src/**"],
            requireVerify: ["npm test"],
            label: "提交前单测",
            verifyHint: "运行 npm test",
            excludeProjects: ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )
        let contractPopulated = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(
            contractPopulated["excludeProjects"] as? [String],
            ["/Users/dev/agentBuild", "/Users/dev/glance"]
        )
    }
}
