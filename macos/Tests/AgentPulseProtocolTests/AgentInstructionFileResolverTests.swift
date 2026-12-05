import XCTest
@testable import AgentPulseNotch

final class AgentInstructionFileResolverTests: XCTestCase {
    private var tempHome: URL!

    override func setUpWithError() throws {
        tempHome = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-agent-md-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempHome, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let tempHome {
            try? FileManager.default.removeItem(at: tempHome)
        }
    }

    func testResolvesDefaultPathsForAllSevenAgents() {
        let expected: [(String, String, String)] = [
            ("pi", "~/.pi/agent/AGENTS.md", "AGENTS.md"),
            ("antigravity", "~/.gemini/config/AGENTS.md", "AGENTS.md"),
            ("claude-code", "~/.claude/CLAUDE.md", "CLAUDE.md"),
            ("codex", "~/.codex/AGENTS.md", "AGENTS.md"),
            ("workbuddy", "~/.workbuddy/AGENTS.md", "AGENTS.md"),
            ("dsh", "~/.dsh/AGENTS.md", "AGENTS.md"),
            ("copilot", "~/.copilot/copilot-instructions.md", "instructions.md"),
        ]

        for (sourceId, expectedDisplay, expectedShortLabel) in expected {
            let spec = AgentInstructionFileResolver.resolve(
                sourceId: sourceId,
                homeDirectory: tempHome.path
            )
            XCTAssertNotNil(spec, "Expected spec for \(sourceId)")
            XCTAssertEqual(spec?.displayPath, expectedDisplay, "displayPath mismatch for \(sourceId)")
            XCTAssertEqual(spec?.shortLabel, expectedShortLabel, "shortLabel mismatch for \(sourceId)")
            XCTAssertEqual(spec?.exists, false, "Should report non-existent before creation for \(sourceId)")
        }
    }

    func testRespectsDaemonHarnessPackPathOverride() throws {
        let customPath = tempHome.appendingPathComponent("custom-claude/CLAUDE.md")
        try FileManager.default.createDirectory(
            at: customPath.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try "# hello".write(to: customPath, atomically: true, encoding: .utf8)

        let spec = AgentInstructionFileResolver.resolve(
            sourceId: "claude-code",
            harnessPackPath: "~/custom-claude/CLAUDE.md",
            homeDirectory: tempHome.path
        )
        XCTAssertEqual(spec?.fileURL.path, customPath.standardizedFileURL.path)
        XCTAssertEqual(spec?.displayPath, "~/custom-claude/CLAUDE.md")
        XCTAssertEqual(spec?.exists, true)
    }

    func testAntigravityFallsBackToGeminiMdWhenOnlyGeminiMdExists() throws {
        let geminiMd = tempHome.appendingPathComponent(".gemini/GEMINI.md")
        try FileManager.default.createDirectory(
            at: geminiMd.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try "# gemini".write(to: geminiMd, atomically: true, encoding: .utf8)

        let spec = AgentInstructionFileResolver.resolve(
            sourceId: "antigravity",
            homeDirectory: tempHome.path
        )
        XCTAssertEqual(spec?.displayPath, "~/.gemini/GEMINI.md")
        XCTAssertEqual(spec?.shortLabel, "GEMINI.md")
        XCTAssertEqual(spec?.exists, true)
    }

    func testEnsureFileExistsCreatesParentWithoutOverwritingExistingContent() throws {
        let target = tempHome.appendingPathComponent(".codex/AGENTS.md")
        XCTAssertTrue(AgentInstructionFileResolver.ensureFileExists(at: target))
        XCTAssertTrue(FileManager.default.fileExists(atPath: target.path))

        try "keep-me".write(to: target, atomically: true, encoding: .utf8)
        XCTAssertTrue(AgentInstructionFileResolver.ensureFileExists(at: target))
        let content = try String(contentsOf: target, encoding: .utf8)
        XCTAssertEqual(content, "keep-me")
    }
}
