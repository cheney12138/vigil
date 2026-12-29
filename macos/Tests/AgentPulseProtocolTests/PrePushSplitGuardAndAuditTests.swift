import Foundation
import XCTest

@testable import AgentPulseNotch

final class PrePushSplitGuardAndAuditTests: XCTestCase {

    // MARK: - Helpers

    private func makeDummyFile(path: String = "src/main.swift") -> ApprovalChangedFileItem {
        ApprovalChangedFileItem(
            relativePath: path,
            statusCode: "M",
            addedCount: 2,
            removedCount: 1,
            preview: FileDiffPreview(
                relativePath: path,
                lines: [],
                addedCount: 2,
                removedCount: 1,
                isTruncated: false,
                isUntracked: false,
                emptyReason: nil
            )
        )
    }

    private func makeSnapshot(
        files: [ApprovalChangedFileItem] = [],
        prePushWarning: String? = nil,
        totalFileCount: Int? = nil
    ) -> ApprovalRepoDiffSnapshot {
        ApprovalRepoDiffSnapshot(
            repoPath: "/tmp/repo",
            repoDisplayName: "repo",
            scopeLabel: "待推送",
            commitSummary: nil,
            files: files,
            emptyReason: nil,
            totalFileCount: totalFileCount,
            prePushWarning: prePushWarning
        )
    }

    // MARK: - 1. InteractionResponse Codable Round-Trip

    func testInteractionResponseCodableRoundTripWithAndWithoutDiffTelemetry() throws {
        let withTelemetry = InteractionResponse(
            requestId: "req-1",
            action: .deny,
            reason: "请先拆步",
            persistDenyRule: false,
            denyRulePattern: nil,
            diffFileCount: 0,
            hasPrePushWarning: true
        )
        let encodedWith = try JSONEncoder().encode(withTelemetry)
        let decodedWith = try JSONDecoder().decode(InteractionResponse.self, from: encodedWith)
        XCTAssertEqual(decodedWith, withTelemetry)
        XCTAssertEqual(decodedWith.diffFileCount, 0)
        XCTAssertEqual(decodedWith.hasPrePushWarning, true)

        let withoutTelemetry = InteractionResponse(
            requestId: "req-2",
            action: .allow
        )
        let encodedWithout = try JSONEncoder().encode(withoutTelemetry)
        let decodedWithout = try JSONDecoder().decode(InteractionResponse.self, from: encodedWithout)
        XCTAssertEqual(decodedWithout, withoutTelemetry)
        XCTAssertNil(decodedWithout.diffFileCount)
        XCTAssertNil(decodedWithout.hasPrePushWarning)

        // Legacy payload missing new optional keys
        let legacyJson = #"{"requestId":"req-legacy","action":"allow"}"#
        let decodedLegacy = try JSONDecoder().decode(InteractionResponse.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(decodedLegacy.requestId, "req-legacy")
        XCTAssertEqual(decodedLegacy.action, .allow)
        XCTAssertNil(decodedLegacy.diffFileCount)
        XCTAssertNil(decodedLegacy.hasPrePushWarning)
    }

    // MARK: - 2. ApprovalAuditRecord Codable Round-Trip

    func testApprovalAuditRecordCodableRoundTripWithAndWithoutNewFields() throws {
        let enriched = ApprovalAuditRecord(
            id: "audit-1",
            ts: 1_765_000_000_000,
            agentType: "claude",
            projectName: "Vigil",
            cwd: "/Users/dev/vigil",
            toolName: "Bash",
            command: "python3 - <<'EOF'\n...\nEOF && git push origin main",
            headline: "推送前含内联脚本改写",
            riskLevel: .high,
            outcome: .deny,
            matchedPattern: "git push",
            ruleId: "rule-push",
            reason: "退回拆步",
            requestId: "req-audit-1",
            sessionId: "sess-audit-1",
            policyRuleLabel: "Git Push 前检查",
            policyRuleSource: "builtin",
            diffFileCount: 0,
            hasPrePushWarning: true
        )
        let encodedEnriched = try JSONEncoder().encode(enriched)
        let decodedEnriched = try JSONDecoder().decode(ApprovalAuditRecord.self, from: encodedEnriched)
        XCTAssertEqual(decodedEnriched, enriched)
        XCTAssertEqual(decodedEnriched.requestId, "req-audit-1")
        XCTAssertEqual(decodedEnriched.sessionId, "sess-audit-1")
        XCTAssertEqual(decodedEnriched.policyRuleLabel, "Git Push 前检查")
        XCTAssertEqual(decodedEnriched.policyRuleSource, "builtin")
        XCTAssertEqual(decodedEnriched.diffFileCount, 0)
        XCTAssertEqual(decodedEnriched.hasPrePushWarning, true)

        let minimal = ApprovalAuditRecord(
            id: "audit-2",
            ts: 1_765_000_000_001,
            agentType: "codex",
            projectName: "Vigil",
            cwd: "/Users/dev/vigil",
            toolName: "Bash",
            headline: "普通执行",
            outcome: .allow
        )
        let encodedMinimal = try JSONEncoder().encode(minimal)
        let decodedMinimal = try JSONDecoder().decode(ApprovalAuditRecord.self, from: encodedMinimal)
        XCTAssertEqual(decodedMinimal, minimal)
        XCTAssertNil(decodedMinimal.requestId)
        XCTAssertNil(decodedMinimal.sessionId)
        XCTAssertNil(decodedMinimal.policyRuleLabel)
        XCTAssertNil(decodedMinimal.policyRuleSource)
        XCTAssertNil(decodedMinimal.diffFileCount)
        XCTAssertNil(decodedMinimal.hasPrePushWarning)

        // Legacy payload missing all newly added optional fields
        let legacyJson = """
        {
          "id": "audit-legacy",
          "ts": 1765000000002,
          "agentType": "pi",
          "projectName": "Demo",
          "cwd": "/tmp/demo",
          "toolName": "Bash",
          "headline": "Legacy record",
          "riskLevel": "medium",
          "outcome": "allow"
        }
        """
        let decodedLegacy = try JSONDecoder().decode(ApprovalAuditRecord.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(decodedLegacy.id, "audit-legacy")
        XCTAssertEqual(decodedLegacy.outcome, .allow)
        XCTAssertNil(decodedLegacy.requestId)
        XCTAssertNil(decodedLegacy.sessionId)
        XCTAssertNil(decodedLegacy.policyRuleLabel)
        XCTAssertNil(decodedLegacy.policyRuleSource)
        XCTAssertNil(decodedLegacy.diffFileCount)
        XCTAssertNil(decodedLegacy.hasPrePushWarning)
    }

    // MARK: - 3. isZeroDiffPrePushMutation

    func testIsZeroDiffPrePushMutation() {
        XCTAssertFalse(InteractionPromptCard.isZeroDiffPrePushMutation(nil))

        let zeroDiffNoWarning = makeSnapshot(files: [], prePushWarning: nil)
        XCTAssertFalse(InteractionPromptCard.isZeroDiffPrePushMutation(zeroDiffNoWarning))

        let hasFilesWithWarning = makeSnapshot(files: [makeDummyFile()], prePushWarning: "命令包含内联改写")
        XCTAssertFalse(InteractionPromptCard.isZeroDiffPrePushMutation(hasFilesWithWarning))

        let zeroDiffWithWarning = makeSnapshot(files: [], prePushWarning: "命令包含内联改写")
        XCTAssertTrue(InteractionPromptCard.isZeroDiffPrePushMutation(zeroDiffWithWarning))
    }

    // MARK: - 4. allowsSessionAlwaysAllowButton

    func testAllowsSessionAlwaysAllowButtonBlocksWhenPrePushWarningPresent() {
        let warningSnapshot = makeSnapshot(files: [], prePushWarning: "推送前含未落盘脚本")
        let cleanSnapshot = makeSnapshot(files: [makeDummyFile()], prePushWarning: nil)

        for agentType in ["pi", "claude"] {
            for risk in [ApprovalRiskLevel.low, ApprovalRiskLevel.medium] {
                XCTAssertFalse(
                    InteractionPromptCard.allowsSessionAlwaysAllowButton(
                        agentType: agentType,
                        riskLevel: risk,
                        snapshot: warningSnapshot
                    ),
                    "Should block always-allow for \(agentType)/\(risk) when prePushWarning != nil"
                )
                XCTAssertEqual(
                    InteractionPromptCard.allowsSessionAlwaysAllowButton(
                        agentType: agentType,
                        riskLevel: risk,
                        snapshot: cleanSnapshot
                    ),
                    InteractionPromptCard.showsSessionAlwaysAllowButton(
                        agentType: agentType,
                        riskLevel: risk
                    )
                )
                XCTAssertEqual(
                    InteractionPromptCard.allowsSessionAlwaysAllowButton(
                        agentType: agentType,
                        riskLevel: risk,
                        snapshot: nil
                    ),
                    InteractionPromptCard.showsSessionAlwaysAllowButton(
                        agentType: agentType,
                        riskLevel: risk
                    )
                )
            }
            XCTAssertFalse(
                InteractionPromptCard.allowsSessionAlwaysAllowButton(
                    agentType: agentType,
                    riskLevel: .high,
                    snapshot: cleanSnapshot
                )
            )
        }
    }

    // MARK: - 5. PulseStore.makeInteractionTraceData

    func testMakeInteractionTraceDataPopulatesContextAndHandlesNilRequest() {
        let longCommand = "echo   hello\n   world   " + String(repeating: "x", count: 300)
        let request = InteractionRequest(
            requestId: "req-trace-1",
            kind: .permission,
            agentType: "claude",
            sessionId: "sess-1",
            cwd: "/Users/dev/agentBuild",
            projectName: "Vigil",
            toolName: "Bash",
            command: longCommand,
            brief: ApprovalDecisionBrief(
                riskLevel: .high,
                headline: "执行含内联改写的推送",
                reversibility: .irreversibleExternal
            ),
            policyRuleLabel: "Git Push 前检查"
        )
        let response = InteractionResponse(
            requestId: "req-trace-1",
            action: .deny,
            reason: String(repeating: "改", count: 250),
            diffFileCount: 0,
            hasPrePushWarning: true
        )

        let data = PulseStore.makeInteractionTraceData(request: request, response: response)
        XCTAssertEqual(data["action"], "respond_to_interaction")
        XCTAssertEqual(data["interactionAction"], "deny")
        XCTAssertEqual(data["requestId"], "req-trace-1")
        XCTAssertEqual(data["agentType"], "claude")
        XCTAssertEqual(data["projectName"], "Vigil")
        XCTAssertEqual(data["cwd"], "/Users/dev/agentBuild")
        XCTAssertEqual(data["toolName"], "Bash")
        XCTAssertEqual(data["headline"], "执行含内联改写的推送")
        XCTAssertEqual(data["policyRuleLabel"], "Git Push 前检查")
        XCTAssertEqual(data["diffFileCount"], "0")
        XCTAssertEqual(data["hasPrePushWarning"], "true")
        XCTAssertNotNil(data["commandPreview"])
        XCTAssertTrue(data["commandPreview"]!.hasPrefix("echo hello world "))
        XCTAssertFalse(data["commandPreview"]!.contains("\n"))
        XCTAssertLessThanOrEqual(data["commandPreview"]!.count, 240)
        XCTAssertEqual(data["reason"]?.count, 200)

        let minimalResponse = InteractionResponse(
            requestId: "req-trace-nil",
            action: .allow,
            diffFileCount: 3,
            hasPrePushWarning: false
        )
        let nilReqData = PulseStore.makeInteractionTraceData(request: nil, response: minimalResponse)
        XCTAssertEqual(nilReqData["action"], "respond_to_interaction")
        XCTAssertEqual(nilReqData["interactionAction"], "allow")
        XCTAssertEqual(nilReqData["requestId"], "req-trace-nil")
        XCTAssertEqual(nilReqData["diffFileCount"], "3")
        XCTAssertEqual(nilReqData["hasPrePushWarning"], "false")
        XCTAssertNil(nilReqData["projectName"])
        XCTAssertNil(nilReqData["toolName"])
        XCTAssertNil(nilReqData["commandPreview"])
        XCTAssertNil(nilReqData["policyRuleLabel"])
    }

    // MARK: - 6. RulesAndAuditView.auditDiffBadge

    func testAuditDiffBadgeVariants() {
        func makeRecord(diffFileCount: Int?, hasPrePushWarning: Bool?) -> ApprovalAuditRecord {
            ApprovalAuditRecord(
                id: UUID().uuidString,
                ts: 1_765_000_000_000,
                agentType: "claude",
                projectName: "Vigil",
                cwd: "/tmp/vigil",
                toolName: "Bash",
                headline: "test",
                outcome: .allow,
                diffFileCount: diffFileCount,
                hasPrePushWarning: hasPrePushWarning
            )
        }

        XCTAssertEqual(
            RulesAndAuditView.auditDiffBadge(for: makeRecord(diffFileCount: 0, hasPrePushWarning: true))?.title,
            "无 Diff · 内联脚本"
        )
        XCTAssertEqual(
            RulesAndAuditView.auditDiffBadge(for: makeRecord(diffFileCount: 2, hasPrePushWarning: true))?.title,
            "含内联改写"
        )
        XCTAssertEqual(
            RulesAndAuditView.auditDiffBadge(for: makeRecord(diffFileCount: nil, hasPrePushWarning: true))?.title,
            "含内联改写"
        )
        XCTAssertEqual(
            RulesAndAuditView.auditDiffBadge(for: makeRecord(diffFileCount: 0, hasPrePushWarning: false))?.title,
            "无 Diff"
        )
        XCTAssertEqual(
            RulesAndAuditView.auditDiffBadge(for: makeRecord(diffFileCount: 0, hasPrePushWarning: nil))?.title,
            "无 Diff"
        )
        XCTAssertEqual(
            RulesAndAuditView.auditDiffBadge(for: makeRecord(diffFileCount: 5, hasPrePushWarning: false))?.title,
            "Diff 5 文件"
        )
        XCTAssertNil(
            RulesAndAuditView.auditDiffBadge(for: makeRecord(diffFileCount: nil, hasPrePushWarning: nil))
        )
        XCTAssertNil(
            RulesAndAuditView.auditDiffBadge(for: makeRecord(diffFileCount: nil, hasPrePushWarning: false))
        )
    }

    // MARK: - 7. ApprovalGitDiffInspector static shell variable expansion (`R=/repo; cd "$R" && git ...`)

    func testExtractInspectableGitReposExpandsStaticShellVarForCdAndGitDashC() {
        let userCmd = """
        R=/Users/jiangchangbo/IdeaProjects/train-trade-search-97116059; cd "$R" && JAVA_HOME=/Library/Java/JavaVirtualMachines/jdk1.8.0_201.jdk/Contents/Home mvn -B -q -Dmaven.gitcommitid.skip=true -pl trade-search-service -am compile 2>&1 | grep -E "ERROR\\]|BUILD" | head -3; git add -A && git commit -q -m "refactor(common-order): 抵用券字段文档类型和注释与返回内容对齐" && git push -q origin feature/UFIIP-2025-97116059/adapt-discount-query-api 2>/dev/null; git log -1 --format='%h %s'; git status -sb | head -1
        """
        let targets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: userCmd,
            fallbackCwd: "/Users/jiangchangbo/multica_workspaces/ws/workdir"
        )
        XCTAssertEqual(targets.count, 1)
        XCTAssertEqual(targets[0].repoPath, "/Users/jiangchangbo/IdeaProjects/train-trade-search-97116059")
        XCTAssertEqual(targets[0].actionKind, .push)
        XCTAssertTrue(targets[0].stagesAll)
        XCTAssertTrue(targets[0].includesWorkingTreeAction)
        XCTAssertTrue(targets[0].includesPush)
        XCTAssertEqual(targets[0].pushRemote, "origin")
        XCTAssertEqual(targets[0].pushTargetBranch, "feature/UFIIP-2025-97116059/adapt-discount-query-api")

        // Chained `export` + `${VAR}` + `git -C "$R"`
        let chainedCmd = #"export BASE=/Users/dev/work; R="${BASE}/honour"; git -C "$R" add -A && git -C "${R}" push origin feat/x"#
        let chainedTargets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: chainedCmd,
            fallbackCwd: "/Users/dev/other"
        )
        XCTAssertEqual(chainedTargets.count, 1)
        XCTAssertEqual(chainedTargets[0].repoPath, "/Users/dev/work/honour")
        XCTAssertTrue(chainedTargets[0].includesPush)

        // Dynamic / undefined variable MUST still refuse to fall back to outer fallbackCwd
        let unknownVarCmd = #"cd "$UNKNOWN_REPO" && git add -A && git push origin main"#
        let unknownTargets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: unknownVarCmd,
            fallbackCwd: "/Users/dev/outer"
        )
        XCTAssertTrue(unknownTargets.isEmpty)

        // Dynamic reassignment (`R=$(mktemp -d)`) MUST invalidate any earlier static value of `R`
        let dynamicOverrideCmd = #"R=/Users/dev/safe; R=$(mktemp -d); cd "$R" && git push origin main"#
        let dynamicTargets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: dynamicOverrideCmd,
            fallbackCwd: "/Users/dev/outer"
        )
        XCTAssertTrue(dynamicTargets.isEmpty)

        // Unresolved `git -C "$NEW"` MUST NOT fall back to currentDir
        let unresolvedDashC = #"git -C "$NEW" push origin main"#
        let unresolvedTargets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: unresolvedDashC,
            fallbackCwd: "/Users/dev/outer"
        )
        XCTAssertTrue(unresolvedTargets.isEmpty)
    }

    func testExtractReferencedLocalRepoDirsExpandsStaticShellVar() throws {
        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent("vigil-shellvar-ref-\(UUID().uuidString)", isDirectory: true)
        let repoDir = tempRoot.appendingPathComponent("my-repo", isDirectory: true)
        try fm.createDirectory(at: repoDir.appendingPathComponent(".git", isDirectory: true), withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempRoot) }

        let cmd = "R=\(repoDir.path); cd \"$R\" && git status"
        let found = FileDiffReader.extractReferencedLocalRepoDirs(
            from: [cmd],
            baseCwd: tempRoot.path
        )
        let expectedPath = URL(fileURLWithPath: repoDir.path).standardizedFileURL.path
        XCTAssertEqual(found, [expectedPath])
    }

    // MARK: - 8. InteractionRequest new optional IPC fields

    func testInteractionRequestCodableRoundTripWithSpansMutationAndRuleSources() throws {
        let req = InteractionRequest(
            requestId: "req-ipc-new",
            kind: .permission,
            agentType: "claude",
            sessionId: "sess-1",
            cwd: "/Users/dev/repo",
            projectName: "repo",
            toolName: "Bash",
            command: "python3 -c \"open('a.txt','w').write('x')\" && git push origin main",
            matchedCommandSpans: [CommandHighlightSpan(start: 0, end: 39)],
            prePushInlineMutation: PrePushInlineMutationInfo(
                matched: true,
                kind: "inline_script_write",
                summary: "python3 内联脚本写文件"
            ),
            policyRuleSources: ["builtin", "project"]
        )
        let data = try JSONEncoder().encode(req)
        let decoded = try JSONDecoder().decode(InteractionRequest.self, from: data)
        XCTAssertEqual(decoded.matchedCommandSpans, [CommandHighlightSpan(start: 0, end: 39)])
        XCTAssertEqual(decoded.prePushInlineMutation?.matched, true)
        XCTAssertEqual(decoded.prePushInlineMutation?.kind, "inline_script_write")
        XCTAssertEqual(decoded.prePushInlineMutation?.summary, "python3 内联脚本写文件")
        XCTAssertEqual(decoded.policyRuleSources, ["builtin", "project"])

        // Legacy payload missing newly added keys
        let legacyJson = #"{"requestId":"req-ipc-legacy","kind":"permission"}"#
        let decodedLegacy = try JSONDecoder().decode(InteractionRequest.self, from: Data(legacyJson.utf8))
        XCTAssertNil(decodedLegacy.matchedCommandSpans)
        XCTAssertNil(decodedLegacy.prePushInlineMutation)
        XCTAssertNil(decodedLegacy.policyRuleSources)
    }

    // MARK: - 9. Pre-push warning fallback alignment & backend trust

    func testPrePushMutationFallbackSkipsDryRunReadOnlyPythonAndEphemeralEdits() {
        // `--dry-run` / `-n` skipped
        XCTAssertTrue(
            ApprovalGitDiffInspector.extractInspectableGitRepos(
                command: "echo x > a.txt && git push --dry-run origin main",
                fallbackCwd: "/tmp/repo"
            ).isEmpty
        )
        XCTAssertTrue(
            ApprovalGitDiffInspector.extractInspectableGitRepos(
                command: "echo x > a.txt && git push -n origin main",
                fallbackCwd: "/tmp/repo"
            ).isEmpty
        )
        // `-o no-verify` must NOT be treated as `-n`
        let pushOpt = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "echo x > a.txt && git push -ono-verify origin main",
            fallbackCwd: "/tmp/repo"
        )
        XCTAssertEqual(pushOpt?.actionKind, .push)
        XCTAssertTrue(pushOpt?.hasPrecedingWriteOrCommitSteps ?? false)

        // Read-only python3 -c / node -e / perl -ei '1' / patch --dry-run / temp sed -i
        for cmd in [
            #"python3 -c "print(1)" && git push origin main"#,
            #"node -e "console.log(1)" && git push origin main"#,
            #"perl -ei '1' && git push origin main"#,
            #"patch --dry-run -p1 < fix.patch && git push origin main"#,
            #"sed -i '' 's/a/b/' /tmp/scratch.txt && git push origin main"#,
            #"sed -i 's/a/b/' /var/tmp/scratch.txt && git push origin main"#,
            #"git status 2>&1 && git push origin main"#,
        ] {
            let target = ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: cmd,
                fallbackCwd: "/Users/dev/repo"
            )
            XCTAssertEqual(target?.actionKind, .push, "Expected push target for: \(cmd)")
            XCTAssertFalse(target?.hasPrecedingWriteOrCommitSteps ?? true, "False positive warning for: \(cmd)")
        }

        // True inline mutations MUST still warn
        for cmd in [
            #"python3 -c "open('a.txt','w').write('x')" && git push origin main"#,
            #"echo hi >&out.txt && git push origin main"#,
            #"sed -i '' 's/a/b/' src/app.swift && git push origin main"#,
        ] {
            let target = ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: cmd,
                fallbackCwd: "/Users/dev/repo"
            )
            XCTAssertEqual(target?.actionKind, .push, "Expected push target for: \(cmd)")
            XCTAssertTrue(target?.hasPrecedingWriteOrCommitSteps ?? false, "Missed mutation warning for: \(cmd)")
        }

        // Unscoped mutation inside unresolvable `cd $UNKNOWN` must NOT leak to unrelated repo
        let scoped = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: #"cd "$UNKNOWN" && sed -i 's/a/b/' foo.txt && cd /Users/dev/honour && git push origin main"#,
            fallbackCwd: "/Users/dev/other"
        )
        XCTAssertEqual(scoped.count, 1)
        XCTAssertEqual(scoped[0].repoPath, "/Users/dev/honour")
        XCTAssertFalse(scoped[0].hasPrecedingWriteOrCommitSteps)
    }

    func testLoadRepoChangesTrustsBackendPrePushInlineMutationOverride() async throws {
        let fm = FileManager.default
        let repoDir = fm.temporaryDirectory.appendingPathComponent("vigil-backend-prepush-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: repoDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: repoDir) }

        func git(_ args: [String]) throws {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/git")
            p.currentDirectoryURL = repoDir
            p.arguments = args
            try p.run()
            p.waitUntilExit()
            XCTAssertEqual(p.terminationStatus, 0, "git \(args.joined(separator: " ")) failed")
        }

        try git(["init", "-b", "main"])
        try git(["config", "user.email", "t@example.com"])
        try git(["config", "user.name", "Test"])
        try "hello\n".write(to: repoDir.appendingPathComponent("a.txt"), atomically: true, encoding: .utf8)
        try git(["add", "a.txt"])
        try git(["commit", "-m", "init"])

        let target = ApprovalGitDiffTarget(
            repoPath: repoDir.path,
            repoDisplayName: "repo",
            actionKind: .push,
            includesWorkingTreeAction: false,
            includesPush: true,
            pushRemote: "origin",
            pushSourceRef: "HEAD",
            hasPrecedingWriteOrCommitSteps: true
        )

        let suppressed = await ApprovalGitDiffInspector.loadRepoChanges(
            target: target,
            backendPrePushMutation: PrePushInlineMutationInfo(matched: false, kind: "", summary: "")
        )
        XCTAssertNil(suppressed.prePushWarning)

        let matched = await ApprovalGitDiffInspector.loadRepoChanges(
            target: target,
            backendPrePushMutation: PrePushInlineMutationInfo(
                matched: true,
                kind: "inline_script_write",
                summary: "python3 内联脚本写文件"
            )
        )
        XCTAssertEqual(matched.prePushWarning, "python3 内联脚本写文件")
    }
}
