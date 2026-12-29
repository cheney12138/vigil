import Foundation
import XCTest
@testable import AgentPulseNotch

final class GuardrailAdversarialMatrixTests: XCTestCase {
    private struct MatrixFixture: Decodable {
        struct HighlightCase: Decodable {
            let id: String
            let command: String
            let rulePattern: String?
            let kind: String
            let forbiddenSubstrings: [String]
            let expectSwiftRiskNotHigh: Bool?
        }

        struct BriefRiskCase: Decodable {
            let id: String
            let toolName: String
            let command: String
            let expectedRiskLevel: String
        }

        struct HighlightAndBriefCases: Decodable {
            let highlightCases: [HighlightCase]
            let briefRiskCases: [BriefRiskCase]
        }

        struct NoiseUntrackedPathCase: Decodable {
            let path: String
            let expectedIsNoise: Bool
        }

        struct ShellRepoExtractionCase: Decodable {
            let id: String
            let command: String
            let fallbackCwd: String
            let expectedRepoPaths: [String]
        }

        struct SwiftRepoAndNoiseCases: Decodable {
            let noiseUntrackedPaths: [NoiseUntrackedPathCase]
            let shellRepoExtractionCases: [ShellRepoExtractionCase]
        }

        let highlightAndBriefCases: HighlightAndBriefCases
        let swiftRepoAndNoiseCases: SwiftRepoAndNoiseCases
    }

    private func loadFixture() throws -> MatrixFixture {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .deletingLastPathComponent() // repo root
        let fixtureURL = repoRoot
            .appendingPathComponent("tests")
            .appendingPathComponent("fixtures")
            .appendingPathComponent("guardrail-adversarial-matrix.json")
        let data = try Data(contentsOf: fixtureURL)
        return try JSONDecoder().decode(MatrixFixture.self, from: data)
    }

    private func makePermissionRequest(
        command: String,
        cwd: String = "/Users/alice/work/repo",
        policyRuleLabel: String? = nil
    ) -> InteractionRequest {
        InteractionRequest(
            requestId: "req-matrix-1",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-matrix",
            cwd: cwd,
            projectName: "repo",
            toolName: "bash",
            createdAt: 1_760_000_000,
            expiresAt: 1_760_000_300,
            command: command,
            reason: "adversarial matrix check",
            policyRuleLabel: policyRuleLabel
        )
    }

    func testHighlightAndBriefCasesMatchSharedFixture() throws {
        let fixture = try loadFixture()

        for tc in fixture.highlightAndBriefCases.highlightCases {
            let request = makePermissionRequest(
                command: tc.command,
                policyRuleLabel: tc.rulePattern != nil ? tc.id : nil
            )
            let persistedRules: [PersistedCommandGuardSummary]
            if let rulePattern = tc.rulePattern {
                persistedRules = [
                    PersistedCommandGuardSummary(
                        id: tc.id,
                        scope: .repo,
                        filePath: ".agentpulse/rules.json",
                        pattern: rulePattern,
                        action: "confirm",
                        reason: "matrix highlight test",
                        enabled: true
                    )
                ]
            } else {
                persistedRules = []
            }

            let brief = LocalApprovalBriefAnalyzer.analyze(
                command: tc.command,
                toolName: "bash",
                cwd: "/Users/alice/work/repo"
            )
            let spans = ApprovalCommandExcerptBuilder.resolveTriggerSpans(
                in: tc.command,
                request: request,
                persistedRules: persistedRules,
                brief: brief
            )
            let ns = tc.command as NSString
            let highlightedTexts = spans.map { ns.substring(with: $0.range) }

            for forbidden in tc.forbiddenSubstrings {
                XCTAssertFalse(
                    highlightedTexts.contains { $0.contains(forbidden) },
                    "[\(tc.id)] highlight spans \(highlightedTexts) must not contain \"\(forbidden)\""
                )
            }

            if tc.expectSwiftRiskNotHigh == true {
                XCTAssertNotEqual(
                    brief.riskLevel,
                    .high,
                    "[\(tc.id)] LocalApprovalBriefAnalyzer must not classify as high risk: \(tc.command)"
                )
            }
        }

        for tc in fixture.highlightAndBriefCases.briefRiskCases {
            let brief = LocalApprovalBriefAnalyzer.analyze(
                command: tc.command,
                toolName: tc.toolName,
                cwd: "/Users/alice/work/repo"
            )
            XCTAssertEqual(
                brief.riskLevel.rawValue,
                tc.expectedRiskLevel,
                "[\(tc.id)] unexpected Swift riskLevel for: \(tc.command)"
            )
        }
    }

    func testNoiseUntrackedPathsMatchSharedFixture() throws {
        let fixture = try loadFixture()
        for tc in fixture.swiftRepoAndNoiseCases.noiseUntrackedPaths {
            XCTAssertEqual(
                ApprovalGitDiffInspector.isNoiseUntrackedPath(tc.path),
                tc.expectedIsNoise,
                "isNoiseUntrackedPath(\"\(tc.path)\") mismatch"
            )
        }
    }

    func testShellRepoExtractionMatchesSharedFixture() throws {
        let fixture = try loadFixture()
        let homeDir = NSHomeDirectory()

        for tc in fixture.swiftRepoAndNoiseCases.shellRepoExtractionCases {
            let resolvedExpected = tc.expectedRepoPaths.map { path in
                path.replacingOccurrences(of: "<HOME>", with: homeDir)
            }
            let targets = ApprovalGitDiffInspector.extractInspectableGitRepos(
                command: tc.command,
                fallbackCwd: tc.fallbackCwd
            )
            let actualPaths = targets.map(\.repoPath)
            XCTAssertEqual(
                actualPaths,
                resolvedExpected,
                "[\(tc.id)] extractInspectableGitRepos mismatch for: \(tc.command)"
            )
        }
    }
}
