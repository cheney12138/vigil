import Foundation
import XCTest

@testable import AgentPulseNotch

final class HighlightAndPresetRigorTests: XCTestCase {

    private func makeRequest(
        command: String,
        toolName: String = "run_command",
        reason: String? = nil,
        policyRuleLabel: String? = nil,
        policyRuleSource: InteractionPolicyRuleSource? = nil,
        origin: ApprovalOrigin? = .vigilPolicyHook,
        presentationMode: InteractionPresentationMode? = .policyGate,
        matchedCommandSpans: [CommandHighlightSpan]? = nil,
        prePushInlineMutation: PrePushInlineMutationInfo? = nil,
        policyRuleSources: [String]? = nil
    ) -> InteractionRequest {
        InteractionRequest(
            requestId: "req-\(UUID().uuidString)",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-1",
            cwd: "/tmp/repo",
            projectName: "repo",
            toolName: toolName,
            createdAt: 1000,
            expiresAt: 61000,
            command: command,
            reason: reason,
            origin: origin,
            presentationMode: presentationMode,
            policyRuleLabel: policyRuleLabel,
            policyRuleSource: policyRuleSource,
            matchedCommandSpans: matchedCommandSpans,
            prePushInlineMutation: prePushInlineMutation,
            policyRuleSources: policyRuleSources
        )
    }

    private func highlightedTexts(
        command: String,
        spans: [ApprovalCommandHighlightSpan]
    ) -> [String] {
        let ns = command as NSString
        return spans.map { ns.substring(with: $0.range) }
    }

    private func regexMatches(_ pattern: String, in text: String) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else {
            return false
        }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, options: [], range: range) != nil
    }

    // 1) Backend matchedCommandSpans take precedence
    func testBackendSpansTakePrecedenceInResolveTriggerSpans() {
        let command = "git add -A && git push origin feature/x"
        let target = "git push"
        let targetRange = (command as NSString).range(of: target)
        let backend = [
            CommandHighlightSpan(
                start: targetRange.location,
                end: targetRange.location + targetRange.length
            ),
        ]
        let req = makeRequest(
            command: command,
            reason: "【全局门禁 · custom-greedy】不要跨段匹配",
            policyRuleLabel: "custom-greedy",
            matchedCommandSpans: backend
        )
        let greedyRule = PersistedCommandGuardSummary(
            id: "custom-greedy",
            scope: .global,
            filePath: "/tmp/rules.json",
            pattern: #"\bgit\b[^\n]*push"#,
            action: "confirm",
            reason: "不要跨段匹配",
            enabled: true,
            hitCount: 0
        )

        let spans = ApprovalCommandExcerptBuilder.resolveTriggerSpans(
            in: command,
            request: req,
            persistedRules: [greedyRule],
            brief: nil,
            backendSpans: backend
        )
        XCTAssertEqual(highlightedTexts(command: command, spans: spans), ["git push"])

        // Out-of-bounds span is safely ignored and falls back without matching across &&
        let badBackend = [CommandHighlightSpan(start: -1, end: 999)]
        let crossSegmentCmd = "git add -A && echo push"
        let crossReq = makeRequest(
            command: crossSegmentCmd,
            reason: "【全局门禁 · custom-greedy】不要跨段匹配",
            policyRuleLabel: "custom-greedy",
            matchedCommandSpans: badBackend
        )
        let fallbackSpans = ApprovalCommandExcerptBuilder.resolveTriggerSpans(
            in: crossSegmentCmd,
            request: crossReq,
            persistedRules: [greedyRule],
            brief: nil,
            backendSpans: badBackend
        )
        XCTAssertTrue(fallbackSpans.isEmpty, "Legacy greedy rule must not match across && when falling back")
    }

    // 2) Legacy greedy persisted rule must NOT highlight across &&
    func testLegacyGreedyPersistedRuleDoesNotHighlightAcrossAndAnd() {
        let command = "git add -A && JAVA_HOME=/x mvn -B -Dmaven.gitcommitid.skip=true"
        let rule = PersistedCommandGuardSummary(
            id: "legacy-git-commit",
            scope: .global,
            filePath: "/tmp/rules.json",
            pattern: #"\bgit\b[^\n]*commit"#,
            action: "confirm",
            reason: "旧版宽泛规则",
            enabled: true,
            hitCount: 0
        )
        let req = makeRequest(
            command: command,
            reason: "【全局门禁 · legacy-git-commit】旧版宽泛规则",
            policyRuleLabel: "legacy-git-commit"
        )

        let spans = ApprovalCommandExcerptBuilder.resolveTriggerSpans(
            in: command,
            request: req,
            persistedRules: [rule],
            brief: nil
        )
        XCTAssertTrue(spans.isEmpty)
    }

    // 3) Commit message prose must NOT trigger dangerous highlight or literalSnippetRanges
    func testCommitMessageProseDoesNotHighlightRmRf() {
        let command = #"git commit -m "rm -rf /""#
        let req = makeRequest(
            command: command,
            reason: "高危拦截",
            policyRuleLabel: "内置高危命令门禁"
        )
        let brief = ApprovalDecisionBrief(
            riskLevel: .high,
            headline: "测试",
            factors: [],
            targets: [],
            riskHighlights: ["rm -rf /"]
        )

        let spans = ApprovalCommandExcerptBuilder.resolveTriggerSpans(
            in: command,
            request: req,
            persistedRules: [],
            brief: brief
        )
        XCTAssertTrue(spans.isEmpty, "rm -rf inside -m \"...\" must not be highlighted")

        let literal = ApprovalCommandExcerptBuilder.literalSnippetRanges(
            in: command,
            snippets: ["rm -rf"]
        )
        XCTAssertTrue(literal.isEmpty)

        // Headless git global-flag skipping: `git -c x=y status commit` must NOT highlight
        let statusCmd = "git -c x=y status commit"
        let headlessReq = makeRequest(
            command: statusCmd,
            reason: "无窗防乱推护栏",
            policyRuleLabel: "无窗防乱推护栏"
        )
        let headlessSpans = ApprovalCommandExcerptBuilder.resolveTriggerSpans(
            in: statusCmd,
            request: headlessReq,
            persistedRules: [],
            brief: nil
        )
        XCTAssertTrue(headlessSpans.isEmpty)
    }

    // 4) Presets must NOT match across shell separators (&& / || / ; / |)
    func testPresetsDoNotMatchAcrossShellSeparators() throws {
        let forcePush = try XCTUnwrap(
            BalancedGuardrailPack.legacyRules.first { $0.id == "vigil-preset-deny-force-push" }
        )
        XCTAssertFalse(regexMatches(forcePush.pattern, in: "git push origin feat/x && rm -f tmp"))
        XCTAssertTrue(regexMatches(forcePush.pattern, in: "git push --force-with-lease origin feat/x"))

        let destructiveGit = try XCTUnwrap(
            BalancedGuardrailPack.legacyRules.first { $0.id == "vigil-preset-confirm-destructive-git" }
        )
        XCTAssertFalse(regexMatches(destructiveGit.pattern, in: "git clean -n && echo foo"))
        XCTAssertTrue(regexMatches(destructiveGit.pattern, in: "git clean -fd"))

        let rmRfPreset = try XCTUnwrap(
            RuleScenarioPreset.presets.first { $0.id == "confirm-force-delete" }
        )
        XCTAssertFalse(regexMatches(rmRfPreset.pattern, in: "rm -v a && grep -r x f"))
        XCTAssertTrue(regexMatches(rmRfPreset.pattern, in: "rm -rf /tmp/foo"))

        let releasePreset = try XCTUnwrap(
            RuleScenarioPreset.presets.first { $0.id == "confirm-release" }
        )
        XCTAssertTrue(regexMatches(releasePreset.pattern, in: "pnpm publish"))
        XCTAssertTrue(regexMatches(releasePreset.pattern, in: "kubectl apply -f a.yaml"))
        XCTAssertTrue(regexMatches(releasePreset.pattern, in: "terraform destroy"))
        XCTAssertFalse(regexMatches(releasePreset.pattern, in: "kubectl get pods"))
        XCTAssertFalse(regexMatches(releasePreset.pattern, in: "echo deploy"))
    }

    // 5) builtInDangerousPatterns highlights global-flagged git, pkill -9, find -delete, etc.
    func testBuiltInDangerousPatternsHighlightNewDangerousForms() {
        let samples = [
            ("git -C /repo reset --hard", "git -C /repo reset --hard"),
            ("pkill -9 node", "pkill -9 node"),
            ("find . -delete", "find . -delete"),
            ("killall node", "killall node"),
            ("kill -s KILL 1234", "kill -s KILL 1234"),
            ("kill -SIGKILL 1234", "kill -SIGKILL 1234"),
            ("git checkout -f main", "git checkout -f main"),
            ("git switch --discard-changes main", "git switch --discard-changes main"),
            ("git stash drop", "git stash drop"),
            ("rm -f -r /tmp/build", "rm -f -r /tmp/build"),
            ("rm --force --recursive /tmp/build", "rm --force --recursive /tmp/build"),
        ]
        for (command, expected) in samples {
            let req = makeRequest(
                command: command,
                reason: "高危拦截",
                policyRuleLabel: "内置高危命令门禁"
            )
            let spans = ApprovalCommandExcerptBuilder.resolveTriggerSpans(
                in: command,
                request: req,
                persistedRules: [],
                brief: nil
            )
            XCTAssertEqual(
                highlightedTexts(command: command, spans: spans),
                [expected],
                "Expected dangerous command to be highlighted: \(command)"
            )
        }
    }

    // 6) allowsSessionAlwaysAllowButton hides on security_guard / immune_guard / prePushInlineMutation.matched
    func testAllowsSessionAlwaysAllowButtonHonorsPolicySourcesAndPrePushMutation() {
        XCTAssertTrue(
            InteractionPromptCard.allowsSessionAlwaysAllowButton(
                agentType: "claude-code",
                riskLevel: .medium,
                snapshot: nil
            )
        )
        XCTAssertFalse(
            InteractionPromptCard.allowsSessionAlwaysAllowButton(
                agentType: "claude-code",
                riskLevel: .medium,
                snapshot: nil,
                policyRuleSources: ["security_guard"]
            )
        )
        XCTAssertFalse(
            InteractionPromptCard.allowsSessionAlwaysAllowButton(
                agentType: "claude-code",
                riskLevel: .medium,
                snapshot: nil,
                policyRuleSources: ["command_guard", "immune_guard"]
            )
        )
        XCTAssertFalse(
            InteractionPromptCard.allowsSessionAlwaysAllowButton(
                agentType: "claude-code",
                riskLevel: .low,
                snapshot: nil,
                prePushInlineMutation: PrePushInlineMutationInfo(
                    matched: true,
                    kind: "inline_write",
                    summary: "推送前会内联修改文件"
                )
            )
        )
        XCTAssertTrue(
            InteractionPromptCard.allowsSessionAlwaysAllowButton(
                agentType: "claude-code",
                riskLevel: .low,
                snapshot: nil,
                prePushInlineMutation: PrePushInlineMutationInfo(
                    matched: false,
                    kind: "none",
                    summary: ""
                )
            )
        )
    }

    // 7) AutoGuardOverlapClassifier ignores read-only kubectl / terraform
    func testAutoGuardOverlapClassifierIgnoresReadOnlyKubectlAndTerraform() {
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-k8s-ro",
                pattern: #"\bkubectl\s+get\s+pods\b"#,
                action: "confirm",
                dangerousCommandGuardEnabled: true,
                gitPushAndReleaseGuardEnabled: true
            ),
            .none
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-tf-ro",
                pattern: #"\bterraform\s+plan\b"#,
                action: "confirm",
                dangerousCommandGuardEnabled: true,
                gitPushAndReleaseGuardEnabled: true
            ),
            .none
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-k8s-apply",
                pattern: #"\bkubectl\s+apply\b"#,
                action: "confirm",
                dangerousCommandGuardEnabled: true,
                gitPushAndReleaseGuardEnabled: true
            ),
            .redundantConfirm
        )
        XCTAssertEqual(
            AutoGuardOverlapClassifier.classify(
                ruleId: "custom-tf-destroy",
                pattern: #"\bterraform\s+destroy\b"#,
                action: "deny",
                dangerousCommandGuardEnabled: true,
                gitPushAndReleaseGuardEnabled: true
            ),
            .upgradedToDeny
        )
    }

    // 8) IncidentRuleDraftBuilder boundary handling on trailing non-word chars
    func testIncidentRuleDraftBuilderHandlesNonWordTrailingCharacter() throws {
        let req = makeRequest(command: "cd /tmp/ foo")
        let draft = try XCTUnwrap(
            IncidentRuleDraftBuilder.fromDeniedInteraction(req, cwd: "/tmp/repo")
        )
        XCTAssertEqual(draft.pattern, #"\bcd\s+\/tmp\/"#)
        XCTAssertFalse(draft.pattern.hasSuffix(#"\b"#))
        XCTAssertTrue(regexMatches(draft.pattern, in: "cd /tmp/ foo"))
    }

    // Bonus: MCP file-edit headline polish
    func testMcpFileEditHeadlinePolish() {
        let normalReq = makeRequest(
            command: "edit src/app.ts",
            toolName: "mcp_agy-fast_fast_apply_edits"
        )
        let normalBrief = ApprovalDecisionBrief(
            riskLevel: .medium,
            headline: "执行工作区命令",
            factors: [],
            targets: []
        )
        let normalExcerpt = ApprovalCommandExcerptBuilder.build(
            command: "edit src/app.ts",
            request: normalReq,
            persistedRules: [],
            brief: normalBrief
        )
        XCTAssertEqual(
            ApprovalHeadlinePresentation.resolve(
                request: normalReq,
                persistedRules: [],
                brief: normalBrief,
                excerpt: normalExcerpt
            ).headline,
            "修改工作区文件"
        )

        let immuneReq = makeRequest(
            command: "edit .env",
            toolName: "edit_file",
            reason: "受保护文件",
            policyRuleSource: .immuneGuard
        )
        let immuneExcerpt = ApprovalCommandExcerptBuilder.build(
            command: "edit .env",
            request: immuneReq,
            persistedRules: [],
            brief: nil
        )
        XCTAssertEqual(
            ApprovalHeadlinePresentation.resolve(
                request: immuneReq,
                persistedRules: [],
                brief: nil,
                excerpt: immuneExcerpt
            ).headline,
            "修改受保护文件"
        )
    }
}
