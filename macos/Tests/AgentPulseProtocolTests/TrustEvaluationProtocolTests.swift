import XCTest

@testable import AgentPulseNotch

final class TrustEvaluationProtocolTests: XCTestCase {

    func testDecodesManagedArtifactItemWithAllEffectivenessStatuses() throws {
        let json = """
        {
          "scannedAt": 1759261200000,
          "vigilRoot": "~/.vigil",
          "handbookDir": "~/.vigil/handbook",
          "items": [
            {
              "id": "rule-effective",
              "category": "policy_guard",
              "scope": "project",
              "title": "禁止直接 force push",
              "description": "拦截 git push --force",
              "origin": "经验沉淀",
              "targetPath": "/Users/dev/.vigil/projects/app/policy.json",
              "displayPath": "~/.vigil/projects/app/policy.json",
              "status": "active",
              "removable": true,
              "effectiveness": {
                "status": "effective",
                "badgeLabel": "已验证有效",
                "detail": "近 14 天成功拦截 4 次高危推送，无误伤",
                "suggestedAction": null,
                "activeDays": 14,
                "beforeRecurrenceCount": 5,
                "afterRecurrenceCount": 0,
                "recurrenceDeltaRatio": -1.0,
                "skillInvocationCount": null,
                "estimatedSavedSeconds": 420,
                "denyCount": 4,
                "confirmCount": 1,
                "overrideAllowCount": 0,
                "precisionRate": 1.0,
                "lastHitAt": 1759261100000
              }
            },
            {
              "id": "rule-violated",
              "category": "handbook_rule",
              "scope": "global",
              "title": "修改接口前必须跑单测",
              "description": "规范手册提醒",
              "origin": "规范手册",
              "targetPath": "/Users/dev/.vigil/handbook/test.md",
              "displayPath": "~/.vigil/handbook/test.md",
              "status": "active",
              "removable": true,
              "effectiveness": {
                "status": "violated",
                "badgeLabel": "出现破戒",
                "detail": "生效后仍复发 3 次，软提示未能约束",
                "suggestedAction": "upgrade_l3",
                "activeDays": 10,
                "beforeRecurrenceCount": 2,
                "afterRecurrenceCount": 3,
                "recurrenceDeltaRatio": 0.5
              }
            },
            {
              "id": "rule-noisy",
              "category": "policy_guard",
              "scope": "global",
              "title": "拦截 rm 命令",
              "description": "命令门禁",
              "origin": "经验沉淀",
              "targetPath": "/Users/dev/.vigil/policy.json",
              "displayPath": "~/.vigil/policy.json",
              "status": "active",
              "removable": true,
              "effectiveness": {
                "status": "high_noise",
                "badgeLabel": "误杀偏高",
                "detail": "拦截 10 次中有 4 次被手动放行",
                "suggestedAction": "narrow_or_remove",
                "activeDays": 7,
                "denyCount": 6,
                "confirmCount": 4,
                "overrideAllowCount": 4,
                "precisionRate": 0.6
              }
            },
            {
              "id": "rule-dormant",
              "category": "handbook_skill",
              "scope": "global",
              "title": "旧迁移脚本",
              "description": "长期未使用",
              "origin": "脚本工具流",
              "targetPath": "/Users/dev/.vigil/skills/vigil-old",
              "displayPath": "~/.vigil/skills/vigil-old",
              "status": "active",
              "removable": true,
              "effectiveness": {
                "status": "dormant",
                "badgeLabel": "长期休眠",
                "detail": "近 30 天零触发，可安全卸载减负",
                "suggestedAction": "uninstall_dormant",
                "activeDays": 35,
                "skillInvocationCount": 0
              }
            }
          ],
          "summary": {
            "activeCount": 4,
            "legacyCount": 0,
            "hookCount": 0,
            "fenceCount": 0,
            "handbookRuleCount": 1,
            "policyGuardCount": 2,
            "totalEstimatedTokens": 120,
            "effectiveCount": 1,
            "attentionCount": 3
          }
        }
        """

        let snapshot = try JSONDecoder().decode(ManagedArtifactsSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snapshot.items.count, 4)

        let eff = try XCTUnwrap(snapshot.items[0].effectiveness)
        XCTAssertEqual(eff.status, .effective)
        XCTAssertEqual(eff.badgeLabel, "已验证有效")
        XCTAssertNil(eff.suggestedAction)
        XCTAssertEqual(eff.activeDays, 14)
        XCTAssertEqual(eff.beforeRecurrenceCount, 5)
        XCTAssertEqual(eff.afterRecurrenceCount, 0)
        XCTAssertEqual(try XCTUnwrap(eff.recurrenceDeltaRatio), -1.0, accuracy: 0.0001)
        XCTAssertEqual(eff.estimatedSavedSeconds, 420)
        XCTAssertEqual(eff.denyCount, 4)
        XCTAssertEqual(eff.confirmCount, 1)
        XCTAssertEqual(eff.overrideAllowCount, 0)
        XCTAssertEqual(try XCTUnwrap(eff.precisionRate), 1.0, accuracy: 0.0001)
        XCTAssertEqual(eff.lastHitAt, 1_759_261_100_000)

        let violated = try XCTUnwrap(snapshot.items[1].effectiveness)
        XCTAssertEqual(violated.status, .violated)
        XCTAssertEqual(violated.suggestedAction, "upgrade_l3")

        let noisy = try XCTUnwrap(snapshot.items[2].effectiveness)
        XCTAssertEqual(noisy.status, .highNoise)
        XCTAssertEqual(noisy.suggestedAction, "narrow_or_remove")
        XCTAssertEqual(try XCTUnwrap(noisy.precisionRate), 0.6, accuracy: 0.0001)

        let dormant = try XCTUnwrap(snapshot.items[3].effectiveness)
        XCTAssertEqual(dormant.status, .dormant)
        XCTAssertEqual(dormant.suggestedAction, "uninstall_dormant")
        XCTAssertEqual(dormant.skillInvocationCount, 0)

        XCTAssertEqual(snapshot.summary.effectiveCount, 1)
        XCTAssertEqual(snapshot.summary.attentionCount, 3)
    }

    func testDecodesManagedArtifactsBackwardCompatibleWithoutEffectivenessOrSummaryCounts() throws {
        let legacyJson = """
        {
          "scannedAt": 1759261000000,
          "vigilRoot": "~/.vigil",
          "handbookDir": "~/.vigil/handbook",
          "items": [
            {
              "id": "legacy-item",
              "category": "efficiency_fence",
              "scope": "global",
              "title": "旧版托管项",
              "description": "无 effectiveness 字段",
              "origin": "能效工坊",
              "targetPath": "/Users/dev/.claude/CLAUDE.md",
              "displayPath": "~/.claude/CLAUDE.md",
              "status": "active",
              "removable": true
            }
          ],
          "summary": {
            "activeCount": 1,
            "legacyCount": 0,
            "hookCount": 0,
            "fenceCount": 1,
            "handbookRuleCount": 0,
            "policyGuardCount": 0,
            "totalEstimatedTokens": 80
          }
        }
        """

        let snapshot = try JSONDecoder().decode(ManagedArtifactsSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(snapshot.items.count, 1)
        XCTAssertNil(snapshot.items[0].effectiveness)
        XCTAssertNil(snapshot.summary.effectiveCount)
        XCTAssertNil(snapshot.summary.attentionCount)
    }

    func testDecodesAssetCandidateWithShadowReplayAndBackwardCompatibility() throws {
        let withReplayJson = """
        {
          "id": "cand-replay-1",
          "fingerprint": "fp-1",
          "source": "verdict_cluster",
          "tier": "repo_rule",
          "exportKind": "l3_hook",
          "scope": "project",
          "projectName": "agentBuild",
          "categoryLabel": "命令门禁",
          "title": "禁止跳过校验直接提交",
          "draftContent": "{\\"kind\\":\\"commandGuard\\",\\"rule\\":{\\"action\\":\\"deny\\",\\"pattern\\":\\"git commit --no-verify\\"}}",
          "targetPath": "/Users/dev/.vigil/projects/agentBuild/policy.json",
          "displayTargetPath": "~/.vigil/projects/agentBuild/policy.json",
          "writeMode": "upsert_block",
          "previewDiff": "+ 拦截 git commit --no-verify",
          "canWrite": true,
          "hitCount": 3,
          "distinctSessionCount": 2,
          "totalFollowupTokens": 4200,
          "confidence": 0.92,
          "latestAt": 1759261200000,
          "evidences": [],
          "shadowReplay": {
            "windowDays": 30,
            "scannedInvocations": 418,
            "matchedFailureCount": 5,
            "potentialFalsePositiveCount": 1,
            "falsePositiveRate": 0.024,
            "estimatedAvoidedTokens": 12800,
            "confidenceLevel": "noisy",
            "headline": "过去 30 天命中 5 次失败提交前命令，同时可能波及 1 次正常调试命令",
            "sampleMatches": [
              "git commit --no-verify -m \\"wip\\"",
              "git commit -n -m \\"quick fix\\""
            ]
          }
        }
        """

        let candidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(withReplayJson.utf8))
        let replay = try XCTUnwrap(candidate.shadowReplay)
        XCTAssertEqual(replay.windowDays, 30)
        XCTAssertEqual(replay.scannedInvocations, 418)
        XCTAssertEqual(replay.matchedFailureCount, 5)
        XCTAssertEqual(replay.potentialFalsePositiveCount, 1)
        XCTAssertEqual(try XCTUnwrap(replay.falsePositiveRate), 0.024, accuracy: 0.0001)
        XCTAssertEqual(replay.estimatedAvoidedTokens, 12800)
        XCTAssertEqual(replay.confidenceLevel, "noisy")
        XCTAssertEqual(replay.headline, "过去 30 天命中 5 次失败提交前命令，同时可能波及 1 次正常调试命令")
        XCTAssertEqual(replay.sampleMatches.count, 2)
        XCTAssertEqual(replay.sampleMatches[0], "git commit --no-verify -m \"wip\"")

        let legacyCandidateJson = """
        {
          "id": "cand-legacy-1",
          "fingerprint": "fp-legacy",
          "projectName": "agentBuild",
          "title": "旧版候选",
          "draftContent": "test",
          "targetPath": "/tmp/AGENTS.md",
          "displayTargetPath": "AGENTS.md"
        }
        """

        let legacyCandidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(legacyCandidateJson.utf8))
        XCTAssertNil(legacyCandidate.shadowReplay)
    }

    func testDecodesTolerantlyWhenEffectivenessAndShadowReplayHaveUnknownOrMissingFields() throws {
        let partialJson = """
        {
          "id": "item-partial",
          "effectiveness": {
            "status": "future_unknown_status",
            "activeDays": "not_an_int"
          }
        }
        """
        let item = try JSONDecoder().decode(ManagedArtifactItem.self, from: Data(partialJson.utf8))
        let eff = try XCTUnwrap(item.effectiveness)
        XCTAssertEqual(eff.status, .observing)
        XCTAssertEqual(eff.activeDays, 0)
        XCTAssertEqual(eff.badgeLabel, "")
        XCTAssertEqual(eff.detail, "")

        let partialReplayJson = """
        {
          "id": "cand-partial",
          "shadowReplay": {
            "matchedFailureCount": 2
          }
        }
        """
        let candidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(partialReplayJson.utf8))
        let replay = try XCTUnwrap(candidate.shadowReplay)
        XCTAssertEqual(replay.windowDays, 30)
        XCTAssertEqual(replay.matchedFailureCount, 2)
        XCTAssertEqual(replay.confidenceLevel, "insufficient")
        XCTAssertEqual(replay.sampleMatches, [])
        XCTAssertNil(replay.falsePositiveRate)
    }
}
