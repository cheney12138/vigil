import Foundation
import XCTest

@testable import AgentPulseNotch

@MainActor
final class DistillationV2ProtocolTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "DistillationV2ProtocolTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private final class SentMessageRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [IpcClientMessage] = []

        func append(_ message: IpcClientMessage) {
            lock.lock()
            messages.append(message)
            lock.unlock()
        }

        func snapshot() -> [IpcClientMessage] {
            lock.lock()
            defer { lock.unlock() }
            return messages
        }
    }

    private func makeConnectedStore() -> (store: PulseStore, recorder: SentMessageRecorder) {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-v2-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        store.setConnectedRunningForTesting(true)
        return (store, recorder)
    }

    // MARK: - 1. Full v2 asset_candidates_update Decoding

    func testDecodesFullV2AssetCandidatesUpdatePayload() throws {
        let json = """
        {
          "type": "asset_candidates_update",
          "ts": 1760000100000,
          "unreadCandidateCount": 3,
          "assetCandidates": [
            {
              "id": "cand-v2-1",
              "fingerprint": "fp-v2-1",
              "source": "live_correction",
              "tier": "repo_rule",
              "exportKind": "l3_hook",
              "scope": "project",
              "projectName": "agentBuild",
              "projectCwd": "/Users/dev/agentBuild",
              "categoryLabel": "精确拦截",
              "title": "禁止使用 git push --force",
              "draftContent": "{\\"kind\\":\\"command_guard\\",\\"pattern\\":\\"\\\\bgit\\\\s+push\\\\b.*--force\\"}",
              "targetPath": "/Users/dev/.vigil/projects/agentBuild/policy.json",
              "displayTargetPath": "~/.vigil/projects/agentBuild/policy.json",
              "writeMode": "append",
              "previewDiff": "+ deny git push --force",
              "canWrite": true,
              "hitCount": 2,
              "distinctSessionCount": 2,
              "totalFollowupTokens": 1200,
              "confidence": 0.96,
              "latestAt": 1760000099000,
              "evidences": [],
              "detectorId": "approval_reject_exact",
              "detectorLabel": "审批拒绝精确模式",
              "overBroadWarning": "需限定 --force 参数避免误伤常规 push",
              "downgradedFromL3Reason": "正则命中 2 条正常命令，降级为 L1",
              "triggeredInLiveFlow": true,
              "decisionTrace": [
                {
                  "gateId": "gate_specificity",
                  "gateLabel": "特异性门禁",
                  "outcome": "pass",
                  "reason": "命中精确参数 --force"
                },
                {
                  "gateId": "gate_replay",
                  "gateLabel": "影子回放",
                  "outcome": "reject",
                  "reason": "检测到 1 条疑似误伤"
                }
              ],
              "shadowReplay": {
                "windowDays": 30,
                "scannedInvocations": 320,
                "matchedFailureCount": 3,
                "potentialFalsePositiveCount": 1,
                "falsePositiveRate": 0.0031,
                "estimatedAvoidedTokens": 4500,
                "confidenceLevel": "noisy",
                "headline": "命中 3 次异常，但存在 1 次潜在误伤",
                "sampleMatches": ["git push --force origin main"],
                "verified": false,
                "sampleFalsePositives": ["git push origin feature"],
                "overBroadWarning": "可能波及普通 git push"
              }
            }
          ],
          "rejectedCandidates": [
            {
              "atomId": "atom-rej-1",
              "detectorId": "wave_rollback_context",
              "fingerprint": "fp-rej-1",
              "projectName": "agentBuild",
              "title": "空洞回退信号",
              "summary": "回退后无环境或命令修复痕迹",
              "filteredReasonCode": "hollow_wave_rollback",
              "filteredReason": "属于正常源码修复循环，非可复用红线",
              "trace": [
                {
                  "gateId": "gate_hollow",
                  "gateLabel": "空洞回退门禁",
                  "outcome": "reject",
                  "reason": "无明确错误特征"
                }
              ],
              "migratedFromLegacy": true,
              "latestAt": 1760000050000
            }
          ],
          "distillPolicy": {
            "engineVersion": 2,
            "strictness": "standard",
            "enabledDetectors": {
              "approval_reject_exact": true,
              "wave_rollback_context": false,
              "real_env_trap": true,
              "l1_violation_upgrade": true,
              "semantic_correction": false
            },
            "liveStripEnabled": true,
            "idleSemanticBudgetPerDay": 25,
            "autoDeliveryContractsEnabled": true,
            "autoL2ScriptsEnabled": false
          },
          "migrationNotice": {
            "fromEngineVersion": 1,
            "toEngineVersion": 2,
            "preservedActiveAssetCount": 6,
            "filteredLegacyCandidateCount": 14,
            "message": "已升级到 v2 五原子沉淀内核，保留 6 条已生效规则并过滤 14 条旧噪声候选。"
          },
          "legacyAuditFindings": [
            {
              "assetId": "legacy-rule-1",
              "title": "宽泛拦截 npm",
              "targetLayer": "L3",
              "severity": "warn",
              "code": "overbroad_regex",
              "reason": "正则 .*npm.* 会误伤常规脚本",
              "suggestedAction": "narrow",
              "suggestedNarrowPattern": "\\\\bnpm\\\\s+publish\\\\b"
            }
          ],
          "idleBudgetStatus": {
            "usedToday": 4,
            "dailyLimit": 25,
            "dateKey": "2026-12-10",
            "hasLlmConfigured": true
          },
          "liveDistillPrompts": [
            {
              "promptId": "live:cand-v2-1",
              "atomId": "cand-v2-1",
              "detectorId": "approval_reject_exact",
              "projectName": "agentBuild",
              "targetLayer": "L3",
              "headline": "发现高确定性规则信号：禁止使用 git push --force",
              "actionLabel": "生成 L3 精确拦截规则",
              "createdAt": 1760000099000,
              "draft": {
                "title": "禁止使用 git push --force",
                "fingerprint": "fp-v2-1",
                "targetLayer": "L3",
                "scope": "project",
                "projectKey": "/Users/dev/agentBuild",
                "projectName": "agentBuild",
                "draftContent": "deny git push --force"
              }
            }
          ]
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
        guard case let .assetCandidatesUpdate(
            candidates,
            lastDecision,
            rejectedCandidates,
            distillPolicy,
            migrationNotice,
            legacyAuditFindings,
            idleBudgetStatus,
            liveDistillPrompts,
            unreadCandidateCount,
            unreadCandidateIds,
            _,
            _,
            ts
        ) = message else {
            return XCTFail("Expected .assetCandidatesUpdate")
        }

        XCTAssertNil(lastDecision)
        XCTAssertEqual(ts, 1760000100000)
        XCTAssertEqual(unreadCandidateCount, 3)
        XCTAssertNil(unreadCandidateIds)

        let cand = try XCTUnwrap(candidates.first)
        XCTAssertEqual(cand.detectorId, "approval_reject_exact")
        XCTAssertEqual(cand.detectorLabel, "审批拒绝精确模式")
        XCTAssertEqual(cand.overBroadWarning, "需限定 --force 参数避免误伤常规 push")
        XCTAssertEqual(cand.downgradedFromL3Reason, "正则命中 2 条正常命令，降级为 L1")
        XCTAssertTrue(cand.triggeredInLiveFlow)
        XCTAssertEqual(cand.decisionTrace.count, 2)
        XCTAssertEqual(cand.decisionTrace[0].gateId, "gate_specificity")
        XCTAssertEqual(cand.decisionTrace[0].outcome, "pass")
        XCTAssertEqual(cand.decisionTrace[1].outcome, "reject")

        let replay = try XCTUnwrap(cand.shadowReplay)
        XCTAssertEqual(replay.verified, false)
        XCTAssertEqual(replay.sampleFalsePositives, ["git push origin feature"])
        XCTAssertEqual(replay.overBroadWarning, "可能波及普通 git push")

        let rejected = try XCTUnwrap(rejectedCandidates?.first)
        XCTAssertEqual(rejected.id, "atom-rej-1")
        XCTAssertEqual(rejected.detectorId, "wave_rollback_context")
        XCTAssertEqual(rejected.filteredReasonCode, "hollow_wave_rollback")
        XCTAssertTrue(rejected.migratedFromLegacy)
        XCTAssertEqual(rejected.trace.count, 1)

        let policy = try XCTUnwrap(distillPolicy)
        XCTAssertEqual(policy.engineVersion, 2)
        XCTAssertEqual(policy.strictness, "standard")
        XCTAssertTrue(policy.isDetectorEnabled("approval_reject_exact"))
        XCTAssertFalse(policy.isDetectorEnabled("wave_rollback_context"))
        XCTAssertFalse(policy.isDetectorEnabled("semantic_correction"))
        XCTAssertTrue(policy.liveStripEnabled)
        XCTAssertEqual(policy.idleSemanticBudgetPerDay, 25)
        XCTAssertTrue(policy.autoDeliveryContractsEnabled)
        XCTAssertFalse(policy.autoL2ScriptsEnabled)

        let notice = try XCTUnwrap(migrationNotice)
        XCTAssertEqual(notice.fromEngineVersion, 1)
        XCTAssertEqual(notice.toEngineVersion, 2)
        XCTAssertEqual(notice.preservedActiveAssetCount, 6)
        XCTAssertEqual(notice.filteredLegacyCandidateCount, 14)

        let finding = try XCTUnwrap(legacyAuditFindings?.first)
        XCTAssertEqual(finding.id, "legacy-rule-1::overbroad_regex")
        XCTAssertEqual(finding.severity, "warn")
        XCTAssertEqual(finding.suggestedAction, "narrow")
        XCTAssertEqual(finding.suggestedNarrowPattern, "\\bnpm\\s+publish\\b")

        let budget = try XCTUnwrap(idleBudgetStatus)
        XCTAssertEqual(budget.usedToday, 4)
        XCTAssertEqual(budget.dailyLimit, 25)
        XCTAssertEqual(budget.dateKey, "2026-12-10")
        XCTAssertTrue(budget.hasLlmConfigured)

        let prompt = try XCTUnwrap(liveDistillPrompts?.first)
        XCTAssertEqual(prompt.id, "live:cand-v2-1")
        XCTAssertEqual(prompt.draftTitle, "禁止使用 git push --force")
        XCTAssertEqual(prompt.draftFingerprint, "fp-v2-1")
        XCTAssertEqual(prompt.draftScope, "project")
        XCTAssertEqual(prompt.draftProjectKey, "/Users/dev/agentBuild")
        XCTAssertEqual(prompt.draft?.draftContent, "deny git push --force")
    }

    // MARK: - 2. Backward Compatibility & Tolerant Decoding

    func testDecodesLegacyAssetCandidatesUpdateWithoutV2Fields() throws {
        let legacyJson = """
        {
          "type": "asset_candidates_update",
          "ts": 1759000000000,
          "assetCandidates": [
            {
              "id": "cand-legacy",
              "fingerprint": "fp-legacy",
              "projectName": "agentBuild",
              "title": "旧版候选",
              "draftContent": "test",
              "targetPath": "/tmp/AGENTS.md",
              "displayTargetPath": "AGENTS.md",
              "shadowReplay": {
                "matchedFailureCount": 1
              }
            }
          ]
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(legacyJson.utf8))
        guard case let .assetCandidatesUpdate(
            candidates,
            lastDecision,
            rejectedCandidates,
            distillPolicy,
            migrationNotice,
            legacyAuditFindings,
            idleBudgetStatus,
            liveDistillPrompts,
            unreadCandidateCount,
            unreadCandidateIds,
            _,
            _,
            ts
        ) = message else {
            return XCTFail("Expected .assetCandidatesUpdate")
        }

        XCTAssertEqual(ts, 1759000000000)
        XCTAssertNil(lastDecision)
        XCTAssertNil(rejectedCandidates)
        XCTAssertNil(distillPolicy)
        XCTAssertNil(migrationNotice)
        XCTAssertNil(legacyAuditFindings)
        XCTAssertNil(idleBudgetStatus)
        XCTAssertNil(liveDistillPrompts)
        XCTAssertNil(unreadCandidateCount)
        XCTAssertNil(unreadCandidateIds)

        let cand = try XCTUnwrap(candidates.first)
        XCTAssertNil(cand.detectorId)
        XCTAssertNil(cand.detectorLabel)
        XCTAssertEqual(cand.decisionTrace, [])
        XCTAssertNil(cand.overBroadWarning)
        XCTAssertNil(cand.downgradedFromL3Reason)
        XCTAssertFalse(cand.triggeredInLiveFlow)
        XCTAssertNil(cand.shadowReplay?.verified)
        XCTAssertEqual(cand.shadowReplay?.sampleFalsePositives, [])
        XCTAssertNil(cand.shadowReplay?.overBroadWarning)
    }

    func testTolerantDecodingOfPartialV2ModelsAndFlatLivePrompt() throws {
        let partialPolicy = try JSONDecoder().decode(DistillPolicyConfig.self, from: Data("{}".utf8))
        XCTAssertEqual(partialPolicy, .default)
        XCTAssertTrue(partialPolicy.isDetectorEnabled("real_env_trap"))
        XCTAssertTrue(partialPolicy.isDetectorEnabled("unknown_future_detector"))

        let flatPromptJson = """
        {
          "promptId": "live:flat-1",
          "atomId": "atom-flat-1",
          "detectorId": "real_env_trap",
          "projectName": "global",
          "targetLayer": "L1",
          "headline": "环境陷阱",
          "actionLabel": "沉淀规范",
          "createdAt": 100,
          "draftTitle": "使用 NVM 切换 Node",
          "draftFingerprint": "fp-flat-1",
          "draftScope": "global",
          "draftProjectKey": null
        }
        """
        let flatPrompt = try JSONDecoder().decode(LiveDistillPrompt.self, from: Data(flatPromptJson.utf8))
        XCTAssertNil(flatPrompt.draft)
        XCTAssertEqual(flatPrompt.draftTitle, "使用 NVM 切换 Node")
        XCTAssertEqual(flatPrompt.draftFingerprint, "fp-flat-1")
        XCTAssertEqual(flatPrompt.draftScope, "global")
        XCTAssertNil(flatPrompt.draftProjectKey)
    }

    // MARK: - 3. ClientMessage Encoding Alignment with TS src/ports/live.ts

    func testEncodesFiveV2ClientMessagesMatchingTsContract() throws {
        let encoder = JSONEncoder()

        func encodeToDict(_ msg: IpcClientMessage) throws -> [String: Any] {
            let data = try encoder.encode(msg)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let policyPatchMsg = IpcClientMessage.distillPolicyUpdate(
            patch: DistillPolicyPatch(
                strictness: "standard",
                enabledDetectors: ["real_env_trap": false],
                liveStripEnabled: false,
                idleSemanticBudgetPerDay: 20,
                autoDeliveryContractsEnabled: true,
                autoL2ScriptsEnabled: false
            )
        )
        let policyDict = try encodeToDict(policyPatchMsg)
        XCTAssertEqual(policyDict["type"] as? String, "distill_policy_update")
        let patchDict = try XCTUnwrap(policyDict["patch"] as? [String: Any])
        XCTAssertEqual(patchDict["strictness"] as? String, "standard")
        XCTAssertEqual(patchDict["liveStripEnabled"] as? Bool, false)
        XCTAssertEqual(patchDict["idleSemanticBudgetPerDay"] as? Int, 20)
        XCTAssertEqual(patchDict["autoDeliveryContractsEnabled"] as? Bool, true)
        XCTAssertEqual(patchDict["autoL2ScriptsEnabled"] as? Bool, false)
        let detectorsDict = try XCTUnwrap(patchDict["enabledDetectors"] as? [String: Bool])
        XCTAssertEqual(detectorsDict["real_env_trap"], false)
        XCTAssertNil(patchDict["engineVersion"])

        let scanDict = try encodeToDict(.distillScanNow(includeSemanticJudge: false))
        XCTAssertEqual(scanDict["type"] as? String, "distill_scan_now")
        XCTAssertEqual(scanDict["includeSemanticJudge"] as? Bool, false)

        let rescueDict = try encodeToDict(.distillRescueRejected(fingerprint: "fp-rescue-42"))
        XCTAssertEqual(rescueDict["type"] as? String, "distill_rescue_rejected")
        XCTAssertEqual(rescueDict["fingerprint"] as? String, "fp-rescue-42")

        let dismissNoticeDict = try encodeToDict(.dismissMigrationNotice)
        XCTAssertEqual(dismissNoticeDict["type"] as? String, "dismiss_migration_notice")

        let liveDismissDict = try encodeToDict(
            .liveDistillAction(promptId: "live:p1", action: "dismiss", dismissReason: .tooBroad)
        )
        XCTAssertEqual(liveDismissDict["type"] as? String, "live_distill_action")
        XCTAssertEqual(liveDismissDict["promptId"] as? String, "live:p1")
        XCTAssertEqual(liveDismissDict["action"] as? String, "dismiss")
        XCTAssertEqual(liveDismissDict["dismissReason"] as? String, "too_broad")

        let livePromoteDict = try encodeToDict(
            .liveDistillAction(promptId: "live:p2", action: "promote")
        )
        XCTAssertEqual(livePromoteDict["type"] as? String, "live_distill_action")
        XCTAssertEqual(livePromoteDict["promptId"] as? String, "live:p2")
        XCTAssertEqual(livePromoteDict["action"] as? String, "promote")
        XCTAssertNil(livePromoteDict["dismissReason"])
    }

    // MARK: - 4. PulseStore v2 State, Optimistic Actions & Workspace Matching

    func testPulseStoreHandlesV2PushAndOptimisticActions() throws {
        let (store, recorder) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        store.triggerDistillScanNow(includeSemanticJudge: true)
        XCTAssertTrue(store.isDistillScanning)

        let notice = UpgradeMigrationNotice(
            fromEngineVersion: 1,
            toEngineVersion: 2,
            preservedActiveAssetCount: 4,
            filteredLegacyCandidateCount: 9,
            message: "已升级至 v2"
        )
        let rejected = RejectedAtomRecord(
            atomId: "atom-1",
            detectorId: "wave_rollback_context",
            fingerprint: "fp-1",
            projectName: "agentBuild",
            title: "被过滤候选",
            filteredReasonCode: "hollow_wave_rollback",
            filteredReason: "无修复锚点",
            latestAt: 100
        )
        let prompt = LiveDistillPrompt(
            promptId: "live:1",
            atomId: "cand-1",
            detectorId: "approval_reject_exact",
            projectName: "agentBuild",
            targetLayer: "L3",
            headline: "实时捕获精确拦截规则",
            actionLabel: "生成 L3 规则",
            createdAt: 500,
            draftScope: "project",
            draftProjectKey: "/Users/dev/agentBuild"
        )
        let finding = LegacyAssetAuditFinding(
            assetId: "artifact-1",
            title: "旧规则 A",
            targetLayer: "L3",
            severity: "warn",
            code: "overbroad_regex",
            reason: "范围过宽",
            suggestedAction: "narrow"
        )
        let policy = DistillPolicyConfig(
            engineVersion: 2,
            strictness: "strict",
            enabledDetectors: DistillPolicyConfig.defaultEnabledDetectors,
            liveStripEnabled: true,
            idleSemanticBudgetPerDay: 15,
            autoDeliveryContractsEnabled: false,
            autoL2ScriptsEnabled: false
        )

        store.handle(.assetCandidatesUpdate(
            assetCandidates: [],
            lastDecision: nil,
            rejectedCandidates: [rejected],
            distillPolicy: policy,
            migrationNotice: notice,
            legacyAuditFindings: [finding],
            idleBudgetStatus: DistillIdleBudgetStatus(usedToday: 2, dailyLimit: 15, dateKey: "2026-12-10", hasLlmConfigured: true),
            liveDistillPrompts: [prompt],
            unreadCandidateCount: 5,
            ts: 1000
        ))

        XCTAssertTrue(store.isDistillScanning)
        store.handle(.ack(requestType: "distill_scan_now", ok: true, detail: nil, ts: 1001))
        XCTAssertFalse(store.isDistillScanning)
        XCTAssertEqual(store.rejectedAssetCandidates, [rejected])
        XCTAssertEqual(store.distillPolicy, policy)
        XCTAssertEqual(store.distillMigrationNotice, notice)
        XCTAssertEqual(store.legacyAssetAuditFindings, [finding])
        XCTAssertEqual(store.distillIdleBudgetStatus?.usedToday, 2)
        XCTAssertEqual(store.liveDistillPrompts, [prompt])
        XCTAssertEqual(store.unreadDistillCandidateCount, 5)

        // 乐观关闭迁移横幅
        store.dismissDistillMigrationNotice()
        XCTAssertNil(store.distillMigrationNotice)

        // 乐观响应实时提示
        store.respondToLiveDistillPrompt(promptId: "live:1", action: "dismiss", dismissReason: .oneOff)
        XCTAssertTrue(store.liveDistillPrompts.isEmpty)

        // 乐观捞回被过滤候选
        store.rescueRejectedCandidate(fingerprint: "fp-1")
        XCTAssertTrue(store.rejectedAssetCandidates.isEmpty)

        // 乐观更新策略
        store.updateDistillPolicy(DistillPolicyPatch(strictness: "standard", liveStripEnabled: false))
        XCTAssertEqual(store.distillPolicy.strictness, "standard")
        XCTAssertFalse(store.distillPolicy.liveStripEnabled)

        // 服务端后续推送带 distillPolicy 但无 migrationNotice 时，应清空横幅
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [],
            lastDecision: nil,
            rejectedCandidates: [],
            distillPolicy: policy,
            migrationNotice: nil,
            legacyAuditFindings: [finding],
            idleBudgetStatus: nil,
            liveDistillPrompts: [],
            unreadCandidateCount: nil,
            ts: 2000
        ))
        XCTAssertNil(store.distillMigrationNotice)
        XCTAssertEqual(store.unreadDistillCandidateCount, 0)

        let sentTypes = recorder.snapshot().map { msg -> String in
            switch msg {
            case .distillScanNow: return "distill_scan_now"
            case .dismissMigrationNotice: return "dismiss_migration_notice"
            case .liveDistillAction: return "live_distill_action"
            case .distillRescueRejected: return "distill_rescue_rejected"
            case .distillPolicyUpdate: return "distill_policy_update"
            default: return "other"
            }
        }
        XCTAssertEqual(sentTypes, [
            "distill_scan_now",
            "dismiss_migration_notice",
            "live_distill_action",
            "distill_rescue_rejected",
            "distill_policy_update",
        ])
    }

    func testLiveDistillPromptWorkspaceMatchingAndLegacyArtifactAuditLookup() throws {
        let (store, _) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        let wsAgentBuild = WorkspaceSummary(
            id: "ws-agentBuild",
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild/"
        )
        let wsOther = WorkspaceSummary(
            id: "ws-other",
            projectName: "otherApp",
            cwd: "/Users/dev/otherApp"
        )

        let globalOlder = LiveDistillPrompt(
            promptId: "live:global-1",
            projectName: "global",
            headline: "全局提示旧",
            createdAt: 100,
            draftScope: "global"
        )
        let globalNewer = LiveDistillPrompt(
            promptId: "live:global-2",
            projectName: "global",
            headline: "全局提示新",
            createdAt: 300,
            draftScope: "global"
        )
        let byProjectName = LiveDistillPrompt(
            promptId: "live:proj-name",
            projectName: "agentBuild",
            headline: "按项目名匹配",
            createdAt: 400,
            draftScope: "project"
        )
        let byProjectKey = LiveDistillPrompt(
            promptId: "live:proj-key",
            projectName: "renamed-dir",
            headline: "按 projectKey 精确匹配",
            createdAt: 200,
            draftScope: "project",
            draftProjectKey: "/Users/dev/agentBuild"
        )

        store.applyAssetCandidatesUpdate(
            [],
            liveDistillPrompts: [globalOlder, globalNewer, byProjectName, byProjectKey]
        )

        // projectKey 精确匹配优先级高于 projectName 与 global
        XCTAssertEqual(store.liveDistillPrompt(forWorkspace: wsAgentBuild)?.promptId, "live:proj-key")
        // 无项目匹配时回落到最新全局提示
        XCTAssertEqual(store.liveDistillPrompt(forWorkspace: wsOther)?.promptId, "live:global-2")

        // 关闭 liveStripEnabled 后立即返回 nil
        store.updateDistillPolicy(DistillPolicyPatch(liveStripEnabled: false))
        XCTAssertNil(store.liveDistillPrompt(forWorkspace: wsAgentBuild))

        // 测试 legacyAuditFinding(forArtifact:) 按 id / title 匹配且优先 warn
        let infoFinding = LegacyAssetAuditFinding(
            assetId: "art-1",
            title: "规则 A",
            severity: "info",
            code: "dormant_rule"
        )
        let warnFinding = LegacyAssetAuditFinding(
            assetId: "art-1",
            title: "规则 A",
            severity: "warn",
            code: "overbroad_regex"
        )
        let titleOnlyFinding = LegacyAssetAuditFinding(
            assetId: "art-other-id",
            title: "独立标题规则",
            severity: "warn",
            code: "vague_rule"
        )
        store.applyAssetCandidatesUpdate([], legacyAuditFindings: [infoFinding, warnFinding, titleOnlyFinding])

        let artifactById = ManagedArtifactItem(id: "art-1", title: "任意标题")
        XCTAssertEqual(store.legacyAuditFinding(forArtifact: artifactById)?.code, "overbroad_regex")

        let artifactByTitle = ManagedArtifactItem(id: "different-id", title: "独立标题规则")
        XCTAssertEqual(store.legacyAuditFinding(forArtifact: artifactByTitle)?.code, "vague_rule")

        let cleanArtifact = ManagedArtifactItem(id: "clean-id", title: "不存在告警")
        XCTAssertNil(store.legacyAuditFinding(forArtifact: cleanArtifact))
    }

    func testEncodesDistillMarkSeenLegacyAuditActionAndRollbackReason() throws {
        let encoder = JSONEncoder()

        func encodeToDict(_ msg: IpcClientMessage) throws -> [String: Any] {
            let data = try encoder.encode(msg)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let markSeenWithIds = try encodeToDict(.distillMarkSeen(candidateIds: ["cand-1", "cand-2"]))
        XCTAssertEqual(markSeenWithIds["type"] as? String, "distill_mark_seen")
        XCTAssertEqual(markSeenWithIds["candidateIds"] as? [String], ["cand-1", "cand-2"])

        let markSeenNilIds = try encodeToDict(.distillMarkSeen(candidateIds: nil))
        XCTAssertEqual(markSeenNilIds["type"] as? String, "distill_mark_seen")
        XCTAssertNil(markSeenNilIds["candidateIds"])

        let keepDict = try encodeToDict(
            .legacyAuditAction(
                assetId: "policy:1",
                code: "overbroad_regex",
                action: "keep",
                narrowPattern: "should_be_omitted"
            )
        )
        XCTAssertEqual(keepDict["type"] as? String, "legacy_audit_action")
        XCTAssertEqual(keepDict["assetId"] as? String, "policy:1")
        XCTAssertEqual(keepDict["code"] as? String, "overbroad_regex")
        XCTAssertEqual(keepDict["action"] as? String, "keep")
        XCTAssertNil(keepDict["narrowPattern"])

        let narrowDict = try encodeToDict(
            .legacyAuditAction(
                assetId: "policy:1",
                code: "overbroad_regex",
                action: "narrow",
                narrowPattern: #"\bnpm\s+publish\b"#
            )
        )
        XCTAssertEqual(narrowDict["type"] as? String, "legacy_audit_action")
        XCTAssertEqual(narrowDict["action"] as? String, "narrow")
        XCTAssertEqual(narrowDict["narrowPattern"] as? String, #"\bnpm\s+publish\b"#)

        let rollbackWithReason = try encodeToDict(
            .rollbackWaveCheckpoint(
                requestId: "req-rb-reason",
                cwd: "/Users/dev/agentBuild",
                waveId: "wave-1",
                checkpointId: "cp-1",
                filePaths: nil,
                reason: "单测失败 (exit 1)"
            )
        )
        XCTAssertEqual(rollbackWithReason["type"] as? String, "rollback_wave_checkpoint")
        XCTAssertEqual(rollbackWithReason["reason"] as? String, "单测失败 (exit 1)")

        let rollbackBlankReason = try encodeToDict(
            .rollbackWaveCheckpoint(
                requestId: "req-rb-blank",
                cwd: "/Users/dev/agentBuild",
                waveId: "wave-2",
                checkpointId: nil,
                filePaths: nil,
                reason: "   "
            )
        )
        XCTAssertNil(rollbackBlankReason["reason"])
    }

    func testPulseStoreHandlesLegacyAuditAndLiveDistillFailureAckWithoutSwallowingError() throws {
        let (store, recorder) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        let finding = LegacyAssetAuditFinding(
            assetId: "policy:legacy-npm",
            title: "宽泛拦截 npm",
            targetLayer: "L3",
            severity: "warn",
            code: "overbroad_regex",
            reason: "容易误伤",
            suggestedAction: "narrow",
            suggestedNarrowPattern: #"\bnpm\s+publish\b"#
        )
        store.applyAssetCandidatesUpdate([], legacyAuditFindings: [finding])

        store.narrowLegacyAuditFinding(finding, narrowPattern: #"\bnpm\s+publish\b"#)
        XCTAssertTrue(store.inFlightLegacyAuditIds.contains(finding.id))

        store.handle(.ack(requestType: "legacy_audit_action", ok: false, detail: "正则校验未通过", ts: 1200))
        XCTAssertFalse(store.inFlightLegacyAuditIds.contains(finding.id))
        XCTAssertTrue(store.managedArtifactsFeedbackIsError)
        XCTAssertEqual(store.managedArtifactsFeedbackMessage, "正则校验未通过")

        store.handle(.ack(requestType: "live_distill_action", ok: false, detail: "实时沉淀写入失败", ts: 1300))

        let sentTypes = recorder.snapshot().map { msg -> String in
            switch msg {
            case .legacyAuditAction: return "legacy_audit_action"
            case .getSnapshot: return "get_snapshot"
            default: return "other"
            }
        }
        XCTAssertEqual(sentTypes, ["legacy_audit_action", "get_snapshot", "get_snapshot"])
    }

    func testDecodesUnreadCandidateIdsAndManagesFreshHighlightLifecycle() throws {
        let jsonWithUnreadIds = """
        {
          "type": "asset_candidates_update",
          "ts": 1760000500000,
          "unreadCandidateCount": 2,
          "unreadCandidateIds": ["cand-new-1", "cand-new-2", "cand-stale"],
          "assetCandidates": [
            {
              "id": "cand-old-1",
              "fingerprint": "fp-old-1",
              "projectName": "agentBuild",
              "title": "存量规则",
              "draftContent": "old rule",
              "targetPath": "/tmp/AGENTS.md",
              "displayTargetPath": "AGENTS.md",
              "latestAt": 1760000100000
            },
            {
              "id": "cand-new-1",
              "fingerprint": "fp-new-1",
              "projectName": "agentBuild",
              "title": "新规则一",
              "draftContent": "new rule 1",
              "targetPath": "/tmp/AGENTS.md",
              "displayTargetPath": "AGENTS.md",
              "latestAt": 1760000300000
            },
            {
              "id": "cand-new-2",
              "fingerprint": "fp-new-2",
              "projectName": "agentBuild",
              "title": "新规则二",
              "draftContent": "new rule 2",
              "targetPath": "/tmp/AGENTS.md",
              "displayTargetPath": "AGENTS.md",
              "latestAt": 1760000400000
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(IpcServerMessage.self, from: Data(jsonWithUnreadIds.utf8))
        guard case let .assetCandidatesUpdate(
            decodedCandidates,
            _, _, _, _, _, _, _,
            decodedUnreadCount,
            decodedUnreadIds,
            _, _, _
        ) = decoded else {
            return XCTFail("Expected .assetCandidatesUpdate")
        }
        XCTAssertEqual(decodedCandidates.count, 3)
        XCTAssertEqual(decodedUnreadCount, 2)
        XCTAssertEqual(decodedUnreadIds, ["cand-new-1", "cand-new-2", "cand-stale"])

        let (store, _) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        store.handle(decoded)
        // 只保留当前有效候选里的未读 ID
        XCTAssertEqual(store.unreadDistillCandidateIds, Set(["cand-new-1", "cand-new-2"]))
        XCTAssertEqual(store.unreadDistillCandidateCount, 2)
        XCTAssertTrue(store.highlightedFreshCandidateIds.isEmpty)

        // 标记已读：清空未读计数与未读集合，并转入 highlightedFreshCandidateIds 保留本次审阅高亮
        store.markDistillCandidatesSeen()
        XCTAssertEqual(store.unreadDistillCandidateCount, 0)
        XCTAssertTrue(store.unreadDistillCandidateIds.isEmpty)
        XCTAssertEqual(store.highlightedFreshCandidateIds, Set(["cand-new-1", "cand-new-2"]))

        // 乐观决策移除某条候选时，同步清理其高亮标记
        store.submitAssetDecision(candidateId: "cand-new-2", action: .dismiss)
        XCTAssertEqual(store.highlightedFreshCandidateIds, Set(["cand-new-1"]))

        // 主动清空全部新规则高亮
        store.clearHighlightedFreshCandidates()
        XCTAssertTrue(store.highlightedFreshCandidateIds.isEmpty)

        // 传入 unreadCandidateIds 且 unreadCandidateCount == nil 时，未读数以有效交集为准
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [decodedCandidates[0], decodedCandidates[1]],
            lastDecision: nil,
            unreadCandidateCount: nil,
            unreadCandidateIds: ["cand-new-1", "missing-id"],
            ts: 1760000600000
        ))
        XCTAssertEqual(store.unreadDistillCandidateIds, Set(["cand-new-1"]))
        XCTAssertEqual(store.unreadDistillCandidateCount, 1)

        // 旧版 daemon 缺省 unreadCandidateIds 时，按 latestAt 降序兜底取前 unreadCandidateCount 条
        let (legacyStore, _) = makeConnectedStore()
        defer { legacyStore.setConnectedRunningForTesting(false) }
        legacyStore.handle(.assetCandidatesUpdate(
            assetCandidates: decodedCandidates,
            lastDecision: nil,
            unreadCandidateCount: 1,
            unreadCandidateIds: nil,
            ts: 1760000700000
        ))
        XCTAssertEqual(legacyStore.unreadDistillCandidateIds, Set(["cand-new-2"]))
        XCTAssertEqual(legacyStore.unreadDistillCandidateCount, 1)

        // requestOpenAutoCaptureFeed 递增 nonce
        let prevNonce = store.openAutoCaptureFeedNonce
        store.requestOpenAutoCaptureFeed()
        XCTAssertEqual(store.openAutoCaptureFeedNonce, prevNonce &+ 1)
    }
}
