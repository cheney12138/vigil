import Darwin
import Foundation
import XCTest

@testable import AgentPulseNotch

final class TerminalTabNavigationTests: XCTestCase {

    // MARK: - LiveTerminalProcessResolver.scoreLiveProcessCandidate

    func testLiveProcessScoringDisambiguatesSameRepoClaudeVsCodexVsIdleZsh() {
        let targetCwd = "/Users/dev/work/agent-pulse"

        let claudeScore = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: targetCwd,
            targetCwd: targetCwd,
            comm: "node",
            args: "node /Users/dev/.local/bin/claude --resume",
            agentType: "claude-code"
        )
        let codexScore = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: targetCwd,
            targetCwd: targetCwd,
            comm: "codex",
            args: "codex",
            agentType: "claude-code"
        )
        let zshScore = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: targetCwd,
            targetCwd: targetCwd,
            comm: "-zsh",
            args: "-zsh",
            agentType: "claude-code"
        )

        XCTAssertEqual(claudeScore, 120)
        XCTAssertEqual(codexScore, 95)
        XCTAssertEqual(zshScore, 70)
        XCTAssertGreaterThan(claudeScore, codexScore)
        XCTAssertGreaterThan(codexScore, zshScore)
    }

    func testLiveProcessScoringExactCwdVsSubdirAndUnrelatedCwd() {
        let targetCwd = "/Users/dev/work/app"

        let exactAgent = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: "/Users/dev/work/app/",
            targetCwd: targetCwd,
            comm: "pi",
            args: "node /opt/homebrew/bin/pi",
            agentType: "pi"
        )
        let subdirAgent = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: "/Users/dev/work/app/macos",
            targetCwd: targetCwd,
            comm: "node",
            args: "node /opt/homebrew/bin/pi",
            agentType: "pi"
        )
        let exactShell = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: targetCwd,
            targetCwd: targetCwd,
            comm: "zsh",
            args: "zsh",
            agentType: "pi"
        )
        let subdirShell = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: "/Users/dev/work/app/macos",
            targetCwd: targetCwd,
            comm: "bash",
            args: "bash",
            agentType: "pi"
        )
        let siblingProject = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: "/Users/dev/work/my-app-v2",
            targetCwd: targetCwd,
            comm: "pi",
            args: "pi",
            agentType: "pi"
        )
        let unrelated = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: "/Users/dev/other-repo",
            targetCwd: targetCwd,
            comm: "pi",
            args: "pi",
            agentType: "pi"
        )

        XCTAssertEqual(exactAgent, 120)
        XCTAssertEqual(subdirAgent, 85)
        XCTAssertEqual(exactShell, 70)
        XCTAssertEqual(subdirShell, 45)
        XCTAssertEqual(siblingProject, 0)
        XCTAssertEqual(unrelated, 0)
    }

    func testLiveProcessPiTokenDoesNotMatchApiDirectoryOrCopilotBinary() {
        let score = LiveTerminalProcessResolver.scoreLiveProcessCandidate(
            processCwd: "/Users/dev/work/api",
            targetCwd: "/Users/dev/work/api",
            comm: "copilot",
            args: "/opt/homebrew/bin/copilot --cwd /Users/dev/work/api",
            agentType: "pi"
        )
        // Should be recognized as another known coding agent (95), NOT target agent "pi" (120).
        XCTAssertEqual(score, 95)
    }

    func testLiveProcessResolverHandlesEmptyTerminalAppPidsSafely() {
        let result = LiveTerminalProcessResolver.resolve(
            hostPid: ProcessInfo.processInfo.processIdentifier,
            cwd: "/Users/dev/work/app",
            agentType: "claude-code",
            terminalAppPids: []
        )
        XCTAssertNil(result)
    }

    // MARK: - Boundary Token & Tab Title Scoring

    func testContainsBoundaryTokenPreventsSubstringFalsePositives() {
        XCTAssertTrue(TerminalTabActivator.containsBoundaryToken("/app", token: "app"))
        XCTAssertTrue(TerminalTabActivator.containsBoundaryToken("app — claude", token: "app"))
        XCTAssertTrue(TerminalTabActivator.containsBoundaryToken("~/app", token: "app"))
        XCTAssertTrue(TerminalTabActivator.containsBoundaryToken("my-app-v2 /work/app", token: "app"))

        XCTAssertFalse(TerminalTabActivator.containsBoundaryToken("my-app-v2", token: "app"))
        XCTAssertFalse(TerminalTabActivator.containsBoundaryToken("my-app-v2 — claude", token: "app"))
        XCTAssertFalse(TerminalTabActivator.containsBoundaryToken("apple", token: "app"))
        XCTAssertFalse(TerminalTabActivator.containsBoundaryToken("app_v2", token: "app"))
    }

    func testScoreTabTitlePrioritizesFullPathAndAgentKeywordsWithoutFalseMatches() {
        let cwd = "/Users/dev/work/app"
        let projectName = "app"
        let agentType = "claude-code"

        let fullPathAndAgent = TerminalTabActivator.scoreTabTitle(
            "/Users/dev/work/app — claude",
            cwd: cwd,
            projectName: projectName,
            agentType: agentType
        )
        let fullPathOnly = TerminalTabActivator.scoreTabTitle(
            "/Users/dev/work/app — zsh",
            cwd: cwd,
            projectName: projectName,
            agentType: agentType
        )
        let dirAndAgent = TerminalTabActivator.scoreTabTitle(
            "app — claude",
            cwd: cwd,
            projectName: projectName,
            agentType: agentType
        )
        let dirOnly = TerminalTabActivator.scoreTabTitle(
            "app — zsh",
            cwd: cwd,
            projectName: projectName,
            agentType: agentType
        )
        let falseSiblingMatch = TerminalTabActivator.scoreTabTitle(
            "my-app-v2 — claude",
            cwd: cwd,
            projectName: projectName,
            agentType: agentType
        )

        XCTAssertEqual(fullPathAndAgent, 120)
        XCTAssertEqual(fullPathOnly, 95)
        XCTAssertEqual(dirAndAgent, 85)
        XCTAssertEqual(dirOnly, 60)
        XCTAssertEqual(falseSiblingMatch, 0)
    }

    // MARK: - AppleScript Builders

    func testBuildTerminalAppScriptUsesValidSdefPropertiesAndZeroTabName() {
        let keywords = TerminalTabActivator.agentMatchKeywords(for: "claude-code")
        let script = TerminalTabActivator.buildTerminalAppScript(
            tty: "/dev/ttys012",
            cwd: "/Users/dev/work/app",
            projectName: "app",
            agentKeywords: keywords
        )

        XCTAssertFalse(script.contains("name of t"), "Terminal.app tab class has no 'name' property in sdef")
        XCTAssertTrue(script.contains("tty of t"))
        XCTAssertTrue(script.contains("custom title of t"))
        XCTAssertTrue(script.contains("processes of t"))
        XCTAssertTrue(script.contains("selected of t"))
        XCTAssertTrue(script.contains("frontmost of w"))
        XCTAssertTrue(script.contains("frontmost of bestWin"))
        XCTAssertTrue(script.contains("selected tab of"))
        XCTAssertTrue(script.contains("hasBoundaryToken"))
        XCTAssertTrue(script.contains("\"claude\""))
    }

    func testBuildITermScriptUsesVariableNamedPathAndZeroSessionPathProperty() {
        let keywords = TerminalTabActivator.agentMatchKeywords(for: "codex")
        let script = TerminalTabActivator.buildITermScript(
            sessionId: "w0t1p0:1234-ABCD",
            tty: "/dev/ttys009",
            cwd: "/Users/dev/work/app",
            projectName: "app",
            agentKeywords: keywords
        )

        XCTAssertFalse(script.contains("path of aSession"), "iTerm2 session class has no 'path' property in sdef")
        XCTAssertTrue(script.contains("variable named \"path\""))
        XCTAssertTrue(script.contains("unique ID"))
        XCTAssertTrue(script.contains("tty of aSession"))
        XCTAssertTrue(script.contains("name of aSession"))
        XCTAssertTrue(script.contains("\"codex\""))
    }

    func testBuildGhosttyScriptUsesWindowTabTerminalHierarchyAndDisambiguation() {
        let keywords = TerminalTabActivator.agentMatchKeywords(for: "pi")
        let activeScript = TerminalTabActivator.buildGhosttyScript(
            cwd: "/Users/dev/work/app",
            resolvedCwd: "/Users/dev/work/app",
            tildeCwd: "~/work/app",
            dirName: "app",
            agentKeywords: keywords,
            allowAppleScriptActivate: true
        )
        let passiveScript = TerminalTabActivator.buildGhosttyScript(
            cwd: "/Users/dev/work/app",
            resolvedCwd: "/Users/dev/work/app",
            tildeCwd: "~/work/app",
            dirName: "app",
            agentKeywords: keywords,
            allowAppleScriptActivate: false
        )

        XCTAssertTrue(activeScript.contains("tabs of w"))
        XCTAssertTrue(activeScript.contains("terminals of tb"))
        XCTAssertTrue(activeScript.contains("working directory"))
        XCTAssertTrue(activeScript.contains("select tab"))
        XCTAssertTrue(activeScript.contains("focus"))
        XCTAssertTrue(activeScript.contains("activate window"))
        XCTAssertTrue(activeScript.contains("\"pi\""))
        XCTAssertTrue(activeScript.contains("\"pi-coding-agent\""))
        XCTAssertTrue(activeScript.contains("hasBoundaryToken"))

        XCTAssertFalse(passiveScript.contains("activate window"))
    }
}
